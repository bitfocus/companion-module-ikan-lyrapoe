import { afterEach, describe, expect, it, vi } from 'vitest'
import {
	discoverFixtures,
	fetchFixtureDmxConfig,
	fetchRdmDeviceInfo,
	getFixtureProfile,
	type DiscoveredFixture,
} from '../api/index.js'
import {
	cloneCapture,
	FakeNetwork,
	fakeDiscoveryOptions,
	lbx8,
	lbx8Lyra,
	lcx10,
	lcx10Lyra,
	lcx10Renamed,
	lcx5,
	lcx5Renamed,
	rdmData,
	withPollReplyBits,
	withRdmGet,
	type Capture,
} from './helpers/captured.js'

const OP_TOD_REQUEST = 0x8000
const OP_RDM = 0x8300

async function discover(captures: Capture[]): Promise<{ network: FakeNetwork; found: DiscoveredFixture[] }> {
	const network = new FakeNetwork(captures)
	vi.stubGlobal('fetch', network.fetch)
	const found = await discoverFixtures(fakeDiscoveryOptions(network))
	found.sort((a, b) => a.ip.localeCompare(b.ip, undefined, { numeric: true }))
	return { network, found }
}

const fetchedHosts = (network: FakeNetwork) => network.fetch.mock.calls.map(([input]) => new URL(input).hostname)

afterEach(() => {
	vi.unstubAllGlobals()
})

describe('discoverFixtures', () => {
	it('finds every captured fixture with its DMX config', async () => {
		const { found } = await discover([lcx5, lcx10, lbx8])
		expect(found).toEqual([
			{
				ip: '192.168.0.15',
				mac: '84:1f:e8:0d:fa:77',
				longName: 'Backlight 1 (LBX8)',
				portAddress: 0,
				sacnOutput: false,
				rdmUid: null,
				dmx: { dmxAddress: 34, protocol: 'artnet', artnetUniverse: 0, sacnUniverse: 1 },
				model: null,
				label: null,
				rdmTimedOut: false,
				sacnUniverseAssumed: false,
			},
			{
				ip: '192.168.0.112',
				mac: '5c:01:3b:3a:05:a8',
				longName: 'LCX5-POE',
				portAddress: 6,
				sacnOutput: false,
				rdmUid: null,
				dmx: { dmxAddress: 5, protocol: 'artnet', artnetUniverse: 6, sacnUniverse: 1 },
				model: 'LCX5-POE',
				label: 'LCX5-POE',
				rdmTimedOut: false,
				sacnUniverseAssumed: true,
			},
			{
				ip: '192.168.0.180',
				mac: '80:f3:da:55:e9:fb',
				longName: 'LCX10-POE Backlight',
				portAddress: 0,
				sacnOutput: false,
				rdmUid: null,
				dmx: { dmxAddress: 1, protocol: 'artnet', artnetUniverse: 0, sacnUniverse: 1 },
				model: null,
				label: null,
				rdmTimedOut: false,
				sacnUniverseAssumed: false,
			},
		])
	})

	it('reads the DMX config over RDM when the web API is behind a password', async () => {
		const { network, found } = await discover([lcx5])
		expect(fetchedHosts(network)).toContain(lcx5.ip)
		expect(found[0]?.dmx).toEqual({ dmxAddress: 5, protocol: 'artnet', artnetUniverse: 6, sacnUniverse: 1 })
	})

	it('reads the model and name over RDM from the UID in the poll reply, as the device list goes to port 6454', async () => {
		const { network, found } = await discover([lcx10Lyra])
		expect(network.sentTo(lcx10Lyra.ip, OP_TOD_REQUEST)).toEqual([])
		expect(network.sentTo(lcx10Lyra.ip, OP_RDM)[0]?.subarray(26, 32).toString('hex')).toBe('1941da55e9fb')
		expect(found).toMatchObject([{ rdmUid: '1941da55e9fb', model: 'LCX10-POE', label: 'LCX10-POE Backlight' }])
	})

	it("ignores a poll reply's responder UID that doesn't carry the node's own manufacturer id", async () => {
		// The LCX5's firmware misplaces the field, so it holds part of the UID and padding
		const { network, found } = await discover([lcx5])
		expect(found[0]?.rdmUid).toBeNull()
		expect(network.sentTo(lcx5.ip, OP_TOD_REQUEST).length).toBeGreaterThan(0)
	})

	it('ignores the RDM model of a fixture whose model ID is 0, as it is a placeholder', async () => {
		const { found } = await discover([lbx8Lyra])
		expect(rdmData(lbx8Lyra, 'DEVICE_MODEL_DESCRIPTION').toString()).toBe('LBX5-POE')
		expect(found).toMatchObject([{ model: null, label: 'Backlight 1 (LBX8)', dmx: { dmxAddress: 34 } }])
	})

	it('prefers the DMX config from the web API, which includes the sACN universe', async () => {
		const capture = cloneCapture(lcx10Lyra)
		const config = capture.http.find((h) => h.method === 'POST' && h.path === '/artnet_cfg_load')!
		config.body = config.body!.replace('"universe_sacn":"1"', '"universe_sacn":"7"')
		const { found } = await discover([capture])
		expect(found[0]?.dmx).toEqual({ dmxAddress: 1, protocol: 'artnet', artnetUniverse: 0, sacnUniverse: 7 })
		expect(found[0]?.model).toBe('LCX10-POE')
	})

	it.each([
		['LCX10', lcx10Renamed, 'Key Left', 'Key Left', 'LCX10-POE'],
		['LCX5', lcx5Renamed, 'LCX5-POE', 'new name', 'LCX5-POE'],
	])(
		'reports the model of a renamed %s, which RDM keeps apart from its name',
		async (_, capture, longName, label, model) => {
			const { found } = await discover([capture])
			expect(found).toMatchObject([{ longName, label, model }])
		},
	)

	it("asks for the RDM device list on the fixture's own port-address", async () => {
		const { network } = await discover([lcx5])
		const [request] = network.sentTo(lcx5.ip, OP_TOD_REQUEST)
		expect(request?.toString('hex')).toBe(lcx5.rdm.todRequest)
	})

	it('reads DMX_START_ADDRESS from the device the fixture lists', async () => {
		const { network } = await discover([lcx5])
		const [request] = network.sentTo(lcx5.ip, OP_RDM)
		const captured = Buffer.from(lcx5.rdm.gets.find((g) => g.pid === 'DMX_START_ADDRESS')!.request, 'hex')
		// The transaction number and so the checksum differ between the module and the capture script
		const comparable = (packet: Buffer) => Buffer.concat([packet.subarray(0, 38), packet.subarray(39, -2)])
		expect(request && comparable(request)).toEqual(comparable(captured))
		expect(request?.subarray(26, 32).toString('hex')).toBe(lcx5.rdm.uids[0])
	})

	it('takes sACN from the GoodOutputA flag of the poll reply, as RDM has no protocol', async () => {
		const { found } = await discover([withPollReplyBits(lcx5, 182, 0x01)])
		expect(found[0]?.sacnOutput).toBe(true)
		expect(found[0]?.dmx).toEqual({ dmxAddress: 5, protocol: 'sacn', artnetUniverse: 6, sacnUniverse: 1 })
	})

	it('falls back to /artnet_cfg_load for firmware that ignores RDM', async () => {
		const { network } = await discover([lcx10])
		expect(network.sentTo(lcx10.ip, OP_TOD_REQUEST).length).toBeGreaterThan(0)
		expect(network.fetch).toHaveBeenCalledWith(
			`http://${lcx10.ip}/artnet_cfg_load`,
			expect.objectContaining({ method: 'POST', body: JSON.stringify({ port: 0 }) }),
		)
	})

	it('reports no DMX config when neither RDM nor the old web API answers', async () => {
		const silent = cloneCapture(lcx5)
		silent.rdm.todData = null
		const { found } = await discover([silent])
		expect(found).toMatchObject([{ ip: lcx5.ip, longName: 'LCX5-POE', dmx: null }])
	})
})

describe('fetchRdmDeviceInfo', () => {
	it('reads the start address, model and label the fixture reports', async () => {
		const network = new FakeNetwork([lcx5])
		await expect(fetchRdmDeviceInfo(lcx5.ip, 6, null, network.createSocket, 500)).resolves.toEqual({
			dmxAddress: rdmData(lcx5, 'DMX_START_ADDRESS').readUInt16BE(0),
			model: 'LCX5-POE',
			label: 'LCX5-POE',
			timedOut: false,
		})
	})

	const lookUp = async (capture: Capture) =>
		fetchRdmDeviceInfo(lcx5.ip, 6, null, new FakeNetwork([capture]).createSocket, 150)

	it('gives up when the fixture refuses its start address', async () => {
		await expect(lookUp(withRdmGet(lcx5, 'DMX_START_ADDRESS', 'nack'))).resolves.toBeNull()
	})

	it('carries on past a refused field', async () => {
		await expect(lookUp(withRdmGet(lcx5, 'DEVICE_LABEL', 'nack'))).resolves.toEqual({
			dmxAddress: 5,
			model: 'LCX5-POE',
			label: null,
			timedOut: false,
		})
	})

	it('keeps the model when DEVICE_INFO is refused, as only a model ID of 0 marks a placeholder', async () => {
		await expect(lookUp(withRdmGet(lcx5, 'DEVICE_INFO', 'nack'))).resolves.toMatchObject({ model: 'LCX5-POE' })
	})

	it('skips a field the fixture never answers and still reads the ones after it', async () => {
		await expect(lookUp(withRdmGet(lcx5, 'DEVICE_INFO', 'drop'))).resolves.toEqual({
			dmxAddress: 5,
			model: 'LCX5-POE',
			label: 'LCX5-POE',
			timedOut: true,
		})
	})

	it('keeps the start address when the later fields time out', async () => {
		const silent = withRdmGet(withRdmGet(lcx5, 'DEVICE_MODEL_DESCRIPTION', 'drop'), 'DEVICE_LABEL', 'drop')
		await expect(lookUp(silent)).resolves.toEqual({ dmxAddress: 5, model: null, label: null, timedOut: true })
	})

	it('gives up when the start address times out', async () => {
		await expect(lookUp(withRdmGet(lcx5, 'DMX_START_ADDRESS', 'drop'))).resolves.toBeNull()
	})

	it('asks a known UID directly, without the device list', async () => {
		const network = new FakeNetwork([lcx10Lyra])
		const uid = Buffer.from('1941da55e9fb', 'hex')
		await expect(fetchRdmDeviceInfo(lcx10Lyra.ip, 0, uid, network.createSocket, 500)).resolves.toEqual({
			dmxAddress: 1,
			model: 'LCX10-POE',
			label: 'LCX10-POE Backlight',
			timedOut: false,
		})
	})

	it("can't find a fixture that sends its device list to port 6454 without its UID", async () => {
		const network = new FakeNetwork([lcx10Lyra])
		await expect(fetchRdmDeviceInfo(lcx10Lyra.ip, 0, null, network.createSocket, 150)).resolves.toBeNull()
	})

	it('gives up when asked on another port-address, which the fixture ignores', async () => {
		const network = new FakeNetwork([lcx5])
		await expect(fetchRdmDeviceInfo(lcx5.ip, 0, null, network.createSocket, 150)).resolves.toBeNull()
	})

	it('gives up on firmware without RDM', async () => {
		const network = new FakeNetwork([lcx10])
		await expect(fetchRdmDeviceInfo(lcx10.ip, 0, null, network.createSocket, 150)).resolves.toBeNull()
	})
})

describe('fetchFixtureDmxConfig', () => {
	it('parses the old firmware config, which sends numbers as strings', async () => {
		vi.stubGlobal('fetch', new FakeNetwork([lbx8]).fetch)
		await expect(fetchFixtureDmxConfig(lbx8.ip, 500)).resolves.toEqual({
			dmxAddress: 34,
			protocol: 'artnet',
			artnetUniverse: 0,
			sacnUniverse: 1,
		})
	})

	it('rejects on the Lyra-PoE firmware, which no longer has the endpoint', async () => {
		vi.stubGlobal('fetch', new FakeNetwork([lcx5]).fetch)
		await expect(fetchFixtureDmxConfig(lcx5.ip, 500)).rejects.toThrow('HTTP 404')
	})
})

describe('fixture profiles', () => {
	it.each([
		['LCX5-POE', 'LCX5'],
		['LCX10-POE Backlight', 'LCX10'],
		['LCX10-POE', 'LCX10'],
		['Backlight 1 (LBX8)', 'LBX8'],
	])('recognises "%s" as %s', (name, model) => {
		expect(getFixtureProfile(name)?.model).toBe(model)
	})

	it('has the footprint the LCX5 reports over RDM', () => {
		const footprint = rdmData(lcx5, 'DEVICE_INFO').readUInt16BE(10)
		expect(getFixtureProfile(lcx5.artnet.decoded.longName)?.channels).toBe(footprint)
	})
})
