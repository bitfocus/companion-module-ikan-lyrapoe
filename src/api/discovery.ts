import dgram from 'node:dgram'
import type { EventEmitter } from 'node:events'
import os from 'node:os'
import { ARTNET_ID, ARTNET_PORT } from './artnet.js'
import { fetchFixtureDmxConfig, type FixtureDmxConfig } from './http.js'
import { fetchRdmDeviceInfo, type RdmDeviceInfo } from './rdm.js'
import { SACN_DEFAULT_UNIVERSE } from './sacn.js'

const OP_POLL = 0x2000
const OP_POLL_REPLY = 0x2100
const LIMITED_BROADCAST = '255.255.255.255'

interface ArtNetNode {
	ip: string
	mac: string
	/** The device name from the fixture's web interface, e.g. "LCX10-POE Backlight". Lyra-PoE 1.3 firmware sends
	 * the name the user set here; earlier firmware keeps the model name */
	longName: string
	/** 15-bit Art-Net port-address of the fixture's output */
	portAddress: number
	/** GoodOutputA bit 0: the output is set to sACN rather than Art-Net */
	sacnOutput: boolean
	/** The fixture's RDM UID as hex, when its poll reply lists one */
	rdmUid: string | null
}

export interface DiscoveredFixture extends ArtNetNode {
	/** null when neither RDM nor the fixture's web API (e.g. password protected) gave it */
	dmx: FixtureDmxConfig | null
	/** The model reported over RDM, e.g. "LCX10-POE"; null for firmware without RDM */
	model: string | null
	/** The name the user gave the fixture, reported over RDM; null for firmware without RDM */
	label: string | null
	/** RDM answered but stopped before every field was read, so a null model or label is unknown */
	rdmTimedOut: boolean
	/** The web API couldn't be read, so `dmx` came from RDM and its sACN universe is the factory default */
	sacnUniverseAssumed: boolean
}

/** Minimal socket surface needed for discovery */
export interface DiscoverySocket extends EventEmitter {
	bind(port: number, address: string | undefined, callback: () => void): void
	send(msg: Buffer, port: number, address: string, callback: (error: Error | null) => void): void
	close(): void
	setBroadcast(flag: boolean): void
}

export function createDgramDiscoverySocket(): DiscoverySocket {
	return dgram.createSocket({ type: 'udp4', reuseAddr: true })
}

interface NetworkAdapter {
	address: string
	netmask: string
}

/** Every external IPv4 address on this machine. Read per poll, so a reconnected adapter is picked up. */
export function listNetworkAdapters(): NetworkAdapter[] {
	return Object.values(os.networkInterfaces())
		.flatMap((addresses) => addresses ?? [])
		.filter((address) => address.family === 'IPv4' && !address.internal)
		.map(({ address, netmask }) => ({ address, netmask }))
}

function ipv4ToNumber(address: string): number {
	return address.split('.').reduce((value, octet) => ((value << 8) | Number(octet)) >>> 0, 0)
}

function numberToIpv4(value: number): string {
	return [24, 16, 8, 0].map((shift) => (value >>> shift) & 0xff).join('.')
}

/** The adapter's subnet broadcast address, or null for a point-to-point link (/31 or /32), which has none */
function subnetBroadcast(adapter: NetworkAdapter): string | null {
	const mask = ipv4ToNumber(adapter.netmask)
	if (mask >= 0xfffffffe) return null
	return numberToIpv4((ipv4ToNumber(adapter.address) | ~mask) >>> 0)
}

interface PollPlan {
	/** Adapter address to send from; null leaves the choice of adapter to the OS */
	bindAddress: string | null
	destinations: string[]
}

/**
 * Work out which socket sends each poll. A broadcast from an unbound socket leaves through whichever
 * single adapter the OS picks, which on a host with virtual adapters (Hyper-V, Q-SYS) may not be the one
 * the fixtures are on, so broadcasts are sent from a socket bound to each relevant adapter instead.
 *
 * `255.255.255.255` also goes out as each adapter's subnet broadcast, because some platforms may still
 * route it by the default route whatever the socket is bound to.
 */
function planPolls(targets: string[], adapters: NetworkAdapter[]): PollPlan[] {
	const destinationsBySource = new Map<string | null, Set<string>>()
	const add = (bindAddress: string | null, destination: string) => {
		const destinations = destinationsBySource.get(bindAddress) ?? new Set<string>()
		destinationsBySource.set(bindAddress, destinations.add(destination))
	}

	for (const target of targets) {
		if (target === LIMITED_BROADCAST && adapters.length > 0) {
			for (const adapter of adapters) {
				add(adapter.address, target)
				const broadcast = subnetBroadcast(adapter)
				if (broadcast) add(adapter.address, broadcast)
			}
			continue
		}

		const onSubnet = adapters.filter((adapter) => subnetBroadcast(adapter) === target)
		if (onSubnet.length > 0) {
			for (const adapter of onSubnet) add(adapter.address, target)
		} else {
			add(null, target)
		}
	}

	return [...destinationsBySource].map(([bindAddress, destinations]) => ({
		bindAddress,
		destinations: [...destinations],
	}))
}

export interface DiscoveryOptions {
	createSocket: () => DiscoverySocket
	/** How long to listen for replies */
	timeoutMs: number
	/** Broadcast the poll this many times — replies to a single poll are occasionally dropped */
	pollCount: number
	/** Broadcast addresses and/or fixture IPs to poll */
	targets: string[]
	adapters: NetworkAdapter[]
	/** How long to wait for a fixture to answer each RDM request */
	rdmTimeoutMs: number
	/** Timeout for the per-fixture HTTP config fetch */
	httpTimeoutMs: number
	log: (level: 'warn' | 'debug', message: string) => void
}

function buildArtPoll(): Buffer {
	return Buffer.concat([ARTNET_ID, Buffer.from([OP_POLL & 0xff, OP_POLL >> 8, 0x00, 0x0e, 0x02, 0x00])])
}

function parseArtPollReply(msg: Buffer, fromIp: string): ArtNetNode | null {
	if (msg.length < 207 || !msg.subarray(0, 8).equals(ARTNET_ID)) return null
	if (msg.readUInt16LE(8) !== OP_POLL_REPLY) return null
	const cstr = (start: number, end: number) => msg.toString('ascii', start, end).replace(/\0.*$/s, '')
	return {
		ip: fromIp,
		mac: [...msg.subarray(201, 207)].map((b) => b.toString(16).padStart(2, '0')).join(':'),
		longName: cstr(44, 108),
		// Net (7 bits) : Sub-Net (4) : SwOut of the first port (4)
		portAddress: ((msg[18] & 0x7f) << 8) | ((msg[19] & 0x0f) << 4) | (msg[190] & 0x0f),
		sacnOutput: (msg[182] & 0x01) !== 0,
		rdmUid: parseDefaultResponderUid(msg),
	}
}

/**
 * The DefaultRespUID of an Art-Net 4 poll reply. Lyra-PoE 1.3 firmware sends its ArtTodData to port 6454 rather
 * than back to the requester, so this is the only way to learn its UID without contending for that port. The
 * field is only trusted when it carries the node's own ESTA manufacturer id: older Lyra-PoE firmware misplaces it.
 */
function parseDefaultResponderUid(msg: Buffer): string | null {
	if (msg.length < 224) return null
	const estaManufacturer = (msg[25] << 8) | msg[24]
	const uid = msg.subarray(218, 224)
	if (estaManufacturer === 0 || uid.readUInt16BE(0) !== estaManufacturer) return null
	return uid.toString('hex')
}

async function bindSocket(socket: DiscoverySocket, address: string | undefined, timeoutMs: number): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const fail = (error: Error) => {
			clearTimeout(timer)
			reject(error)
		}
		const timer = setTimeout(() => {
			socket.off('error', fail)
			reject(new Error('Timed out binding discovery socket'))
		}, timeoutMs)
		socket.once('error', fail)
		// Art-Net 4 nodes reply to the poll's source port, so an ephemeral port avoids
		// contending for 6454 with other Art-Net receivers on this host
		socket.bind(0, address, () => {
			clearTimeout(timer)
			socket.off('error', fail)
			socket.setBroadcast(true)
			resolve()
		})
	})
}

/** Broadcast ArtPoll from each adapter and collect every node that replies, keyed by IP */
async function discoverArtNetNodes(options: DiscoveryOptions): Promise<ArtNetNode[]> {
	const nodes = new Map<string, ArtNetNode>()
	const plans = planPolls(options.targets, options.adapters)
	const open: { socket: DiscoverySocket; plan: PollPlan }[] = []

	// Each failure is logged once per discovery. Only a target the user listed is worth a warning:
	// a virtual or disconnected adapter failing is routine
	const reported = new Set<string>()
	const report = (plan: PollPlan, message: string) => {
		if (reported.has(message)) return
		reported.add(message)
		options.log(plan.bindAddress === null ? 'warn' : 'debug', message)
	}

	const openSocket = async (plan: PollPlan): Promise<Error | null> => {
		const source = plan.bindAddress ?? 'the default adapter'
		const socket = options.createSocket()
		socket.on('message', (msg: Buffer, rinfo: { address: string }) => {
			const node = parseArtPollReply(msg, rinfo.address)
			if (node) nodes.set(node.ip, node)
		})
		try {
			await bindSocket(socket, plan.bindAddress ?? undefined, options.timeoutMs)
		} catch (e) {
			socket.close()
			const error = e instanceof Error ? e : new Error(String(e))
			report(plan, `Could not poll from ${source}: ${error.message}`)
			return error
		}
		socket.on('error', (error: Error) => report(plan, `Poll socket on ${source} failed: ${error.message}`))
		open.push({ socket, plan })
		return null
	}

	try {
		const bindResults = await Promise.all(plans.map(openSocket))
		const bindError = bindResults.find((error) => error !== null)
		if (open.length === 0 && bindError) throw bindError

		const poll = buildArtPoll()
		const gap = Math.max(50, Math.floor(options.timeoutMs / (options.pollCount + 1)))
		for (let i = 0; i < options.pollCount; i++) {
			for (const { socket, plan } of open) {
				for (const destination of plan.destinations) {
					socket.send(poll, ARTNET_PORT, destination, (error) => {
						if (error) report(plan, `Could not poll ${destination}: ${error.message}`)
					})
				}
			}
			await new Promise((r) => setTimeout(r, gap))
		}
		await new Promise((r) => setTimeout(r, gap))
	} finally {
		for (const { socket } of open) socket.close()
	}

	return [...nodes.values()]
}

/**
 * Read a node's DMX config, model and name. Lyra-PoE firmware answers RDM; its web API is behind a password on
 * firmware before 1.3. The older Eth2DMX firmware ignores RDM but serves its config over HTTP without one. The web
 * API's config is preferred, as unlike RDM it includes the sACN universe.
 */
async function fetchFixtureDetails(
	node: ArtNetNode,
	options: DiscoveryOptions,
): Promise<Pick<DiscoveredFixture, 'dmx' | 'model' | 'label' | 'rdmTimedOut' | 'sacnUniverseAssumed'>> {
	const [rdm, http] = await Promise.all([
		fetchRdmDeviceInfo(
			node.ip,
			node.portAddress,
			node.rdmUid === null ? null : Buffer.from(node.rdmUid, 'hex'),
			options.createSocket,
			options.rdmTimeoutMs,
		).catch((e: unknown) => {
			options.log('debug', `RDM lookup on ${node.ip} failed: ${e instanceof Error ? e.message : String(e)}`)
			return null
		}),
		fetchFixtureDmxConfig(node.ip, options.httpTimeoutMs).catch(() => null),
	])
	return {
		dmx: http ?? (rdm && dmxConfigFromRdm(node, rdm)),
		model: rdm?.model ?? null,
		label: rdm?.label ?? null,
		rdmTimedOut: rdm?.timedOut ?? false,
		sacnUniverseAssumed: http === null && rdm !== null,
	}
}

function dmxConfigFromRdm(node: ArtNetNode, rdm: RdmDeviceInfo): FixtureDmxConfig {
	return {
		dmxAddress: rdm.dmxAddress,
		protocol: node.sacnOutput ? 'sacn' : 'artnet',
		artnetUniverse: node.portAddress,
		// Neither Art-Net nor RDM reports the sACN universe, so assume the factory default
		sacnUniverse: SACN_DEFAULT_UNIVERSE,
	}
}

/** Discover nodes and enrich each with its DMX config, model and name, over RDM and the fixture's web API */
export async function discoverFixtures(options: DiscoveryOptions): Promise<DiscoveredFixture[]> {
	const nodes = await discoverArtNetNodes(options)
	return Promise.all(nodes.map(async (node) => ({ ...node, ...(await fetchFixtureDetails(node, options)) })))
}
