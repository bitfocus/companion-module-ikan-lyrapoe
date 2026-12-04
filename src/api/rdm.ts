import { ARTNET_ID, ARTNET_PORT, ARTNET_PROTOCOL_VERSION } from './artnet.js'
import type { DiscoverySocket } from './discovery.js'

const OP_TOD_REQUEST = 0x8000
const OP_TOD_DATA = 0x8100
const OP_RDM = 0x8300

const RDM_START_CODE = 0xcc
const RDM_SUB_START_CODE = 0x01
const RDM_GET_COMMAND = 0x20
const RDM_GET_COMMAND_RESPONSE = 0x21
const RDM_RESPONSE_ACK = 0x00
const RDM_RESPONSE_NACK_REASON = 0x02
const PID_DEVICE_INFO = 0x0060
const PID_DEVICE_MODEL_DESCRIPTION = 0x0080
const PID_DEVICE_LABEL = 0x0082
const PID_DMX_START_ADDRESS = 0x00f0

/** Read in this order; only the start address is required */
const PIDS = [PID_DMX_START_ADDRESS, PID_DEVICE_INFO, PID_DEVICE_MODEL_DESCRIPTION, PID_DEVICE_LABEL] as const

/** ESTA's prototyping manufacturer id, for a controller that has no registered one */
const CONTROLLER_UID = Buffer.from([0x7f, 0xf0, 0x00, 0x00, 0x00, 0x01])

/** Requests are resent at this interval until answered, as UDP replies are occasionally dropped */
const RESEND_INTERVAL_MS = 250

function artNetHeader(opCode: number): Buffer {
	const header = Buffer.alloc(12)
	ARTNET_ID.copy(header, 0)
	header.writeUInt16LE(opCode, 8)
	header.writeUInt16BE(ARTNET_PROTOCOL_VERSION, 10)
	return header
}

function buildTodRequest(portAddress: number): Buffer {
	// Filler (2), Spare (7), Net, Command (0 = TodFull), AdCount, Address[32]
	const body = Buffer.alloc(9 + 3 + 32)
	body[9] = (portAddress >> 8) & 0x7f
	body[11] = 1
	body[12] = portAddress & 0xff
	return Buffer.concat([artNetHeader(OP_TOD_REQUEST), body])
}

/** The first UID in an ArtTodData for this port-address, or null if it lists none */
function parseTodData(msg: Buffer, portAddress: number): Buffer | null {
	if (msg.length < 28 || msg.readUInt16LE(8) !== OP_TOD_DATA) return null
	// RdmVer, Port, Spare (6), BindIndex, Net, CommandResponse, Address, UidTotal (2), BlockCount, UidCount
	if ((msg[21] & 0x7f) !== portAddress >> 8 || msg[23] !== (portAddress & 0xff)) return null
	if (msg[27] === 0 || msg.length < 34) return null
	return msg.subarray(28, 34)
}

function buildRdmGet(portAddress: number, uid: Buffer, transaction: number, pid: number): Buffer {
	const rdm = Buffer.concat([
		Buffer.from([RDM_START_CODE, RDM_SUB_START_CODE, 24]),
		uid,
		CONTROLLER_UID,
		// Transaction, port id, message count, sub-device (2), command class, PID (2), PDL
		Buffer.from([transaction & 0xff, 1, 0, 0, 0, RDM_GET_COMMAND, pid >> 8, pid & 0xff, 0]),
	])
	const checksum = rdm.reduce((sum, byte) => sum + byte, 0) & 0xffff
	// RdmVer (1 = RDM standard v1.0), Filler, Spare (7), Net, Command (0 = process), Address
	const header = Buffer.from([1, 0, 0, 0, 0, 0, 0, 0, 0, (portAddress >> 8) & 0x7f, 0, portAddress & 0xff])
	// ArtRdm carries the RDM packet without its start code
	return Buffer.concat([artNetHeader(OP_RDM), header, rdm.subarray(1), Buffer.from([checksum >> 8, checksum & 0xff])])
}

/**
 * The parameter data of an ArtRdm ACK from `uid` answering a GET of `pid`, `'nack'` if the fixture refused it, or
 * null if the message is something else
 */
function parseRdmGetResponse(msg: Buffer, uid: Buffer, pid: number): Buffer | 'nack' | null {
	if (msg.length < 24 + 23 || msg.readUInt16LE(8) !== OP_RDM) return null
	const rdm = msg.subarray(24)
	if (rdm[0] !== RDM_SUB_START_CODE || !rdm.subarray(8, 14).equals(uid)) return null
	if (rdm[19] !== RDM_GET_COMMAND_RESPONSE || rdm.readUInt16BE(20) !== pid) return null
	if (rdm[15] === RDM_RESPONSE_NACK_REASON) return 'nack'
	if (rdm[15] !== RDM_RESPONSE_ACK) return null
	const length = rdm[22]
	if (rdm.length < 23 + length) return null
	return rdm.subarray(23, 23 + length)
}

/** RDM text fields are ASCII, up to 32 characters, and some fixtures pad them with NULs */
function parseRdmText(data: Buffer): string | null {
	const text = data.toString('latin1').replace(/\0.*$/s, '').trim()
	return text === '' ? null : text
}

export interface RdmDeviceInfo {
	dmxAddress: number
	/**
	 * DEVICE_MODEL_DESCRIPTION, e.g. "LCX10-POE". Renaming the fixture doesn't change it, unlike the label. Null when
	 * DEVICE_INFO reports model ID 0: the LBX range on Lyra-PoE 1.3.3 firmware reports that with "LBX5-POE" whatever
	 * the model, along with other placeholder values
	 */
	model: string | null
	/** DEVICE_LABEL: the name the user gave the fixture in its web interface */
	label: string | null
	/** The fixture stopped answering before every field was read, so a null field is unknown rather than unset */
	timedOut: boolean
}

/**
 * Read a fixture's DMX start address, model and name over RDM, tunnelled through Art-Net. The fixture only answers
 * on its own port-address, so that must come from its ArtPollReply. Pass the fixture's RDM UID when its poll reply
 * gives one; otherwise it is asked for its device list first. `timeoutMs` applies to each request. Resolves to null
 * if it doesn't report a start address.
 */
export async function fetchRdmDeviceInfo(
	ip: string,
	portAddress: number,
	knownUid: Buffer | null,
	createSocket: () => DiscoverySocket,
	timeoutMs: number,
): Promise<RdmDeviceInfo | null> {
	const socket = createSocket()
	let resendTimer: NodeJS.Timeout | undefined
	let timeoutTimer: NodeJS.Timeout | undefined
	try {
		return await new Promise<RdmDeviceInfo | null>((resolve, reject) => {
			let uid = knownUid
			let step = 0
			let timedOut = false
			// Null where the fixture refused a field or didn't answer for it
			const results: (Buffer | null)[] = []
			const getRequest = (target: Buffer) => buildRdmGet(portAddress, target, step, PIDS[step])
			let request = uid ? getRequest(uid) : buildTodRequest(portAddress)
			const send = () => socket.send(request, ARTNET_PORT, ip, () => {})

			const finish = () => {
				const [dmxAddress, deviceInfo, model, label] = results
				if (!dmxAddress || dmxAddress.length < 2) return resolve(null)
				const placeholderModel = !!deviceInfo && deviceInfo.length >= 4 && deviceInfo.readUInt16BE(2) === 0
				resolve({
					dmxAddress: dmxAddress.readUInt16BE(0),
					model: !placeholderModel && model ? parseRdmText(model) : null,
					label: label ? parseRdmText(label) : null,
					timedOut,
				})
			}

			// Each request gets the whole timeout, so one dropped reply doesn't cost the fields after it
			const restartTimeout = () => {
				clearTimeout(timeoutTimer)
				timeoutTimer = setTimeout(() => {
					timedOut = true
					// Without the device or its start address there is nothing to go on; a later field is skipped
					if (!uid || step === 0) return finish()
					results[step] = null
					next(uid)
				}, timeoutMs)
			}

			const next = (target: Buffer) => {
				step++
				if (step === PIDS.length) return finish()
				request = getRequest(target)
				send()
				restartTimeout()
			}

			socket.on('error', reject)
			socket.on('message', (msg: Buffer, rinfo: { address: string }) => {
				if (rinfo.address !== ip || !msg.subarray(0, 8).equals(ARTNET_ID)) return
				if (!uid) {
					uid = parseTodData(msg, portAddress)
					if (!uid) return
					request = getRequest(uid)
					send()
					restartTimeout()
					return
				}
				const data = parseRdmGetResponse(msg, uid, PIDS[step])
				if (data === null) return
				results[step] = data === 'nack' ? null : data
				if (step === 0 && data === 'nack') return finish()
				next(uid)
			})
			restartTimeout()
			socket.bind(0, undefined, () => {
				send()
				resendTimer = setInterval(send, RESEND_INTERVAL_MS)
			})
		})
	} finally {
		clearInterval(resendTimer)
		clearTimeout(timeoutTimer)
		socket.close()
	}
}
