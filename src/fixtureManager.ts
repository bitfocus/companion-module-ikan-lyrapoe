import type { DropdownChoice } from '@companion-module/base'
import {
	createTransport,
	DEFAULT_FIXTURE_STATE,
	discoverFixtures,
	DMX_PROTOCOL_LABELS,
	encodeFixtureState,
	getFixtureProfile,
	listNetworkAdapters,
	UNKNOWN_FIXTURE_PROFILE,
	type DiscoveredFixture,
	type DiscoverySocket,
	type DmxProtocol,
	type DmxTransport,
	type FixtureDmxConfig,
	type FixtureProfile,
	type FixtureState,
} from './api/index.js'
import type { ProtocolSetting } from './config.js'

/** Whether an action/feedback applies to every fixture, or only to the ones picked in its multi-select */
export type FixtureTarget = 'all' | 'select'

export interface ManagedFixture {
	/** Stable id derived from the MAC address */
	id: string
	ip: string
	/** Device name from the fixture's web UI (its RDM label, if it has RDM); defaults to the model but the user can change it */
	name: string
	profile: FixtureProfile
	dmx: FixtureDmxConfig
	protocol: DmxProtocol
	state: FixtureState
	online: boolean
}

/** Patch to merge into each fixture's state, or a function computing one per fixture */
export type StatePatch = Partial<FixtureState> | ((fixture: ManagedFixture) => Partial<FixtureState>)

export function universeOf(fixture: ManagedFixture): number {
	return fixture.protocol === 'sacn' ? fixture.dmx.sacnUniverse : fixture.dmx.artnetUniverse
}

export interface FixtureManagerOptions {
	createSocket: () => DiscoverySocket
	log: (level: 'info' | 'warn' | 'error' | 'debug', message: string) => void
	/** Called after the fixture list changes (new fixture, or one went offline) */
	onFixturesChanged: () => void
}

export class FixtureManager {
	readonly #fixtures = new Map<string, ManagedFixture>()
	readonly #transports = new Map<string, DmxTransport>()
	readonly #options: FixtureManagerOptions
	#protocolSetting: ProtocolSetting = 'auto'
	#sorted: ManagedFixture[] | null = null

	constructor(options: FixtureManagerOptions) {
		this.#options = options
	}

	/** Sorted by DMX address, then IP */
	get fixtures(): ManagedFixture[] {
		this.#sorted ??= [...this.#fixtures.values()].sort(
			(a, b) => a.dmx.dmxAddress - b.dmx.dmxAddress || a.ip.localeCompare(b.ip, undefined, { numeric: true }),
		)
		return this.#sorted
	}

	getFixture(id: string): ManagedFixture | undefined {
		return this.#fixtures.get(id)
	}

	/**
	 * Unknown ids are skipped. The option can be switched to an expression, which may yield a single id or a
	 * comma-separated string rather than an array.
	 */
	getFixtures(ids: string[]): ManagedFixture[] {
		const value: unknown = ids
		const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : []
		return list.flatMap((id) => this.#fixtures.get(String(id).trim()) ?? [])
	}

	/** Resolve an action/feedback fixture selection to the fixtures it targets */
	resolveTargets(target: FixtureTarget, ids: string[]): ManagedFixture[] {
		return target === 'all' ? this.fixtures : this.getFixtures(ids)
	}

	fixtureChoices(modeSwitchingOnly: boolean): DropdownChoice<string>[] {
		return this.fixtures
			.filter((f) => !modeSwitchingOnly || f.profile.modeChannel)
			.map((f) => ({
				id: f.id,
				label: `${f.name} (${f.ip}, DMX ${f.dmx.dmxAddress})${f.online ? '' : ' [offline]'}`,
			}))
	}

	setProtocolSetting(setting: ProtocolSetting): void {
		if (setting === this.#protocolSetting) return
		this.#protocolSetting = setting
		for (const fixture of this.#fixtures.values()) {
			fixture.protocol = this.#resolveProtocol(fixture.dmx)
			this.#applyState(fixture)
		}
		this.#pruneTransports()
	}

	/** Poll for fixtures; resolves to whether anything about the fixture list changed */
	async discover(targets: string[], timeoutMs: number): Promise<boolean> {
		const found = await discoverFixtures({
			createSocket: this.#options.createSocket,
			targets,
			adapters: listNetworkAdapters(),
			timeoutMs,
			pollCount: 3,
			rdmTimeoutMs: 1000,
			httpTimeoutMs: 3000,
			log: this.#options.log,
		})

		const seen = new Set<string>()
		let changed = false
		for (const node of found) {
			const id = fixtureId(node)
			seen.add(id)
			const existing = this.#fixtures.get(id)
			const { name, profile } = identifyFixture(node)
			if (!node.dmx) {
				if (!existing) {
					this.#options.log('warn', `Found ${name} at ${node.ip} but could not read its DMX config`)
				}
				continue
			}
			if (existing) {
				// A poll whose web request failed only has the default sACN universe, so keep the one read before
				const dmx = node.sacnUniverseAssumed ? { ...node.dmx, sacnUniverse: existing.dmx.sacnUniverse } : node.dmx
				const dmxChanged = JSON.stringify(existing.dmx) !== JSON.stringify(dmx)
				// A label missing because RDM timed out says nothing about the name, so keep the one shown
				const currentName = node.label === null && node.rdmTimedOut ? existing.name : name
				if (existing.name !== currentName) {
					existing.name = currentName
					changed = true
				}
				// Keep the known profile if the model can no longer be told; the hardware hasn't changed
				const profileChanged = profile !== null && profile !== existing.profile
				if (profileChanged) existing.profile = profile
				if (profileChanged || dmxChanged || existing.ip !== node.ip || !existing.online) {
					existing.ip = node.ip
					existing.dmx = dmx
					existing.protocol = this.#resolveProtocol(dmx)
					existing.online = true
					this.#applyState(existing)
					changed = true
				}
			} else {
				if (!profile) {
					this.#options.log(
						'info',
						`Unable to determine model of "${name}" at ${node.ip} from its name; showing all controls`,
					)
				}
				const fixture: ManagedFixture = {
					id,
					ip: node.ip,
					name,
					profile: profile ?? UNKNOWN_FIXTURE_PROFILE,
					dmx: node.dmx,
					protocol: this.#resolveProtocol(node.dmx),
					state: { ...DEFAULT_FIXTURE_STATE },
					online: true,
				}
				this.#fixtures.set(id, fixture)
				this.#options.log(
					'info',
					`Found "${fixture.name}" at ${fixture.ip} (${DMX_PROTOCOL_LABELS[fixture.protocol]}, DMX ${fixture.dmx.dmxAddress})`,
				)
				changed = true
			}
		}

		for (const fixture of this.#fixtures.values()) {
			if (!seen.has(fixture.id) && fixture.online) {
				fixture.online = false
				this.#options.log('warn', `${fixture.name} at ${fixture.ip} did not answer the poll`)
				changed = true
			}
		}

		if (changed) {
			this.#sorted = null
			this.#pruneTransports()
			this.#options.onFixturesChanged()
		}
		return changed
	}

	/**
	 * Drop every offline fixture, e.g. one removed from the rig, and return them. One that comes back is found
	 * again by the next poll, under the same MAC-based id.
	 */
	forgetOffline(): ManagedFixture[] {
		const forgotten = [...this.#fixtures.values()].filter((f) => !f.online)
		if (forgotten.length === 0) return []
		for (const fixture of forgotten) this.#fixtures.delete(fixture.id)
		this.#sorted = null
		this.#pruneTransports()
		this.#options.onFixturesChanged()
		return forgotten
	}

	/** Merge a partial state into each target fixture and transmit */
	updateState(fixtures: ManagedFixture[], patch: StatePatch): void {
		for (const fixture of fixtures) {
			Object.assign(fixture.state, typeof patch === 'function' ? patch(fixture) : patch)
			this.#applyState(fixture)
		}
	}

	destroy(): void {
		for (const transport of this.#transports.values()) transport.stop()
		this.#transports.clear()
		this.#fixtures.clear()
		this.#sorted = null
	}

	#resolveProtocol(dmx: FixtureDmxConfig): DmxProtocol {
		return this.#protocolSetting === 'auto' ? dmx.protocol : this.#protocolSetting
	}

	#applyState(fixture: ManagedFixture): void {
		const values = encodeFixtureState(fixture.profile, fixture.state)
		this.#transportFor(fixture).setSlots(universeOf(fixture), fixture.dmx.dmxAddress, values)
	}

	#transportFor(fixture: ManagedFixture): DmxTransport {
		const key = transportKey(fixture)
		let transport = this.#transports.get(key)
		if (!transport) {
			transport = createTransport(fixture.protocol, fixture.ip)
			const started = transport
			started.start().catch((e) => {
				this.#options.log('error', `Failed to start ${key}: ${String(e)}`)
				// Forget it so the next command retries with a fresh transport instead of sending into the void
				if (this.#transports.get(key) === started) this.#transports.delete(key)
			})
			this.#transports.set(key, transport)
		}
		return transport
	}

	/** Stop transports no fixture sends to any more (its IP, protocol or universe changed), so they stop refreshing */
	#pruneTransports(): void {
		const inUse = new Set([...this.#fixtures.values()].map(transportKey))
		for (const [key, transport] of this.#transports) {
			if (!inUse.has(key)) {
				transport.stop()
				this.#transports.delete(key)
			}
		}
	}
}

/** Transports keep resending every universe they have been given, so each one serves a single fixture universe */
function transportKey(fixture: ManagedFixture): string {
	return `${fixture.protocol}:${fixture.ip}:${universeOf(fixture)}`
}

/**
 * The name to show for a fixture, and its profile. Fixtures with RDM report their model, which survives a rename;
 * otherwise the model must be part of the device name.
 */
export function identifyFixture(node: DiscoveredFixture): { name: string; profile: FixtureProfile | null } {
	return {
		name: node.label ?? node.longName,
		profile: (node.model === null ? null : getFixtureProfile(node.model)) ?? getFixtureProfile(node.longName),
	}
}

function fixtureId(node: DiscoveredFixture): string {
	return node.mac.replace(/:/g, '')
}
