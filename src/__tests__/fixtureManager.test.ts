import { afterEach, describe, expect, it, vi } from 'vitest'
import { FixtureManager } from '../fixtureManager.js'
import {
	allCaptures,
	cloneCapture,
	FakeNetwork,
	lbx8,
	lbx8Lyra,
	lcx10,
	lcx10Lyra,
	lcx10Renamed,
	lcx5,
	lcx5Renamed,
	withPollReplyBits,
	type Capture,
} from './helpers/captured.js'

const transports = vi.hoisted(() => [] as { host: string; stop: () => void }[])

// Keep DMX off the real network: the captured fixtures' IPs are real lights
vi.mock('../api/index.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('../api/index.js')>()),
	createTransport: (_protocol: string, host: string) => {
		const transport = { host, start: vi.fn(async () => {}), stop: vi.fn(), setSlots: vi.fn() }
		transports.push(transport)
		return transport
	},
}))

/** A manager on a network whose fixtures can be changed between polls */
function setup(initial: Capture[]) {
	let network = new FakeNetwork(initial)
	const onFixturesChanged = vi.fn()
	const manager = new FixtureManager({
		createSocket: () => network.createSocket(),
		log: () => {},
		onFixturesChanged,
	})
	const poll = async (captures: Capture[]) => {
		network = new FakeNetwork(captures)
		vi.stubGlobal('fetch', network.fetch)
		return manager.discover(['255.255.255.255'], 100)
	}
	return { manager, poll, onFixturesChanged }
}

const idOf = (capture: Capture) => capture.artnet.decoded.mac.replace(/:/g, '')

afterEach(() => {
	vi.unstubAllGlobals()
	transports.length = 0
})

describe('FixtureManager', () => {
	it('keeps a fixture that stops answering, as offline', async () => {
		const { manager, poll } = setup(allCaptures)
		await poll(allCaptures)
		await poll([lcx5, lcx10])
		expect(manager.fixtures.map((f) => [f.name, f.online])).toEqual([
			['LCX10-POE Backlight', true],
			['LCX5-POE', true],
			['Backlight 1 (LBX8)', false],
		])
	})

	it('forgets offline fixtures and stops sending to them', async () => {
		const { manager, poll, onFixturesChanged } = setup(allCaptures)
		await poll(allCaptures)
		// Sending state opens a transport per fixture, which keeps resending until stopped
		manager.updateState(manager.fixtures, { intensity: 50 })
		await poll([lcx5, lcx10])
		onFixturesChanged.mockClear()

		const forgotten = manager.forgetOffline()

		expect(forgotten.map((f) => f.id)).toEqual([idOf(lbx8)])
		expect(manager.fixtures.map((f) => f.id)).toEqual([idOf(lcx10), idOf(lcx5)])
		expect(manager.getFixture(idOf(lbx8))).toBeUndefined()
		expect(onFixturesChanged).toHaveBeenCalledOnce()
		const lbx8Transports = transports.filter((t) => t.host === lbx8.ip)
		expect(lbx8Transports.length).toBeGreaterThan(0)
		for (const transport of lbx8Transports) expect(transport.stop).toHaveBeenCalled()
	})

	it('does nothing when every fixture is online', async () => {
		const { manager, poll, onFixturesChanged } = setup(allCaptures)
		await poll(allCaptures)
		onFixturesChanged.mockClear()

		expect(manager.forgetOffline()).toEqual([])
		expect(manager.fixtures).toHaveLength(3)
		expect(onFixturesChanged).not.toHaveBeenCalled()
	})

	it('finds a forgotten fixture again, under the same id, when it comes back', async () => {
		const { manager, poll } = setup(allCaptures)
		await poll(allCaptures)
		await poll([lcx5, lcx10])
		manager.forgetOffline()

		await poll(allCaptures)

		expect(manager.getFixture(idOf(lbx8))).toMatchObject({ name: 'Backlight 1 (LBX8)', online: true })
	})

	it.each([
		['LCX10', lcx10Renamed, 'Key Left'],
		['LCX5', lcx5Renamed, 'new name'],
	])("knows a renamed %s's model from RDM and shows the name the user gave it", async (model, capture, name) => {
		const { manager, poll } = setup([capture])
		await poll([capture])
		expect(manager.fixtures.map((f) => [f.name, f.profile.model])).toEqual([[name, model]])
	})

	it('takes the model from the name when RDM gives a placeholder model', async () => {
		const { manager, poll } = setup([lbx8Lyra])
		await poll([lbx8Lyra])
		expect(manager.fixtures.map((f) => [f.name, f.profile.model])).toEqual([['Backlight 1 (LBX8)', 'LBX8']])
	})

	it('finds the new and older firmware together', async () => {
		const captures = [lcx5, lcx10Lyra, lbx8Lyra]
		const { manager, poll } = setup(captures)
		await poll(captures)
		expect(manager.fixtures.map((f) => [f.name, f.profile.model, f.dmx.dmxAddress])).toEqual([
			['LCX10-POE Backlight', 'LCX10', 1],
			['LCX5-POE', 'LCX5', 5],
			['Backlight 1 (LBX8)', 'LBX8', 34],
		])
	})

	it('keeps the name when RDM times out before the label', async () => {
		const { manager, poll, onFixturesChanged } = setup([lcx5Renamed])
		await poll([lcx5Renamed])
		onFixturesChanged.mockClear()
		const noLabel = cloneCapture(lcx5Renamed)
		noLabel.rdm.gets = noLabel.rdm.gets.filter((g) => g.pid !== 'DEVICE_LABEL')

		await expect(poll([noLabel])).resolves.toBe(false)

		expect(manager.fixtures.map((f) => f.name)).toEqual(['new name'])
		expect(onFixturesChanged).not.toHaveBeenCalled()
	})

	it("keeps a fixture's sACN universe when its web API misses a poll", async () => {
		// The LCX10 set to sACN universe 7: the poll reply has the sACN flag, the web API has the universe
		const onSacn = withPollReplyBits(lcx10Lyra, 182, 0x01)
		const config = onSacn.http.find((h) => h.method === 'POST' && h.path === '/artnet_cfg_load')!
		config.body = '{"dmx":"1","universe_artnet":"0","universe_sacn":"7","protocol":1 }'
		const { manager, poll, onFixturesChanged } = setup([onSacn])
		await poll([onSacn])
		onFixturesChanged.mockClear()
		const webDown = cloneCapture(onSacn)
		webDown.http = []

		await expect(poll([webDown])).resolves.toBe(false)

		expect(manager.fixtures.map((f) => [f.protocol, f.dmx.sacnUniverse])).toEqual([['sacn', 7]])
		expect(onFixturesChanged).not.toHaveBeenCalled()
	})

	it('follows a rename of a known fixture', async () => {
		const { manager, poll, onFixturesChanged } = setup([lcx10Lyra])
		await poll([lcx10Lyra])
		onFixturesChanged.mockClear()

		await expect(poll([lcx10Renamed])).resolves.toBe(true)

		expect(manager.fixtures.map((f) => [f.name, f.profile.model])).toEqual([['Key Left', 'LCX10']])
		expect(onFixturesChanged).toHaveBeenCalledOnce()
	})

	it('keeps the profile when RDM stops answering and the name no longer has the model', async () => {
		const { manager, poll } = setup([lcx10Renamed])
		await poll([lcx10Renamed])
		const silent = cloneCapture(lcx10Renamed)
		silent.rdm.gets = []

		await poll([silent])

		expect(manager.fixtures.map((f) => [f.name, f.profile.model, f.online])).toEqual([['Key Left', 'LCX10', true]])
	})
})
