## Ikan Lyra PoE Lights

Control Ikan Lyra PoE fixtures over Art-Net or sACN. One connection handles every fixture on the network. Learn more about Lyra PoE Lighting [here](https://ikancorp.com/product-category/poe-lighting/).

## Setup

| Setting                          | What it does                                                                                                                                                     |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Poll Addresses**               | Where to look for fixtures. Use your subnet's broadcast address (default `255.255.255.255`), plus the IP of any fixture on another subnet. Separate with commas. |
| **Search For Fixtures Interval** | How often (in seconds) to look for fixtures again.                                                                                                               |
| **Protocol**                     | **Auto** uses whatever each fixture is set to in its web interface. **Art-Net** or **sACN** forces that protocol for all fixtures, so set the fixtures to match. |
| **Value Scale**                  | Show intensity, saturation, RGB and green/magenta as **Percentage** or **DMX (0-255)**.                                                                          |

## Finding fixtures

Fixtures are found automatically (they answer an Art-Net poll even when set to sACN). Use **Search for Fixtures** to re-scan if needed.

- A fixture that stops answering is shown as **offline**: its buttons dim and **Fixture Online** turns false. The connection stays OK as long as at least one fixture answers.
- **Forget Offline Fixtures** removes everything currently offline. A fixture that comes back is found again on the next search.

## Fixture names

Fixtures appear under the **Device Name** set in their web interface.

- **Fully updated fixtures** (light firmware Ver2.10+ and network module firmware 1.3.3+ (HW Rev A) or 1.0.0.8+ (HW Rev B)): the model is read from the fixture, so name it anything.
- **Older firmware:** the model is read from the name, so keep it in there (e.g. `LCX10-POE Key`). If the model can't be found, the fixture still works but shows every control (CCT, HSI and RGB).

## Actions

Most actions and feedbacks target **All Fixtures** or **Select Fixtures**. With several selected, a feedback is only true when it's true for all of them.

- **Set / Adjust Intensity**
- **Set / Adjust Color Temperature** (limited to each fixture's range)
- **Set Green/Magenta**, **Set Hue / Saturation**, **Set Red / Green / Blue** (each also switches the fixture to the matching color mode)
- **Set Color Mode** (CCT, HSI or RGB; only fixtures that support switching are listed)
- **Save / Recall / Clear Light Preset**
- **Search for Fixtures** / **Forget Offline Fixtures**

## Feedbacks

- **Fixture Online**: the fixture answered the last search
- **Color Mode**: the fixture is in the chosen mode
- **Intensity**: intensity is above a threshold
- **Light Preset Active**: every fixture in the preset still has the saved values
- **Light Preset Saved**: the slot holds a preset

## Light presets

There are 100 slots, saved with the connection (they survive restarts and are included in exports).

- **Save** stores the mode, intensity, color temperature, green/magenta, hue/saturation and RGB of the chosen fixtures, replacing the slot's contents.
- **Recall** sends those values back to the fixtures in the preset only. Fixtures are matched by MAC address, so changing a fixture's IP or DMX address doesn't break a preset. Offline or forgotten fixtures are skipped.

## Button presets

- **All Fixtures:** intensity (full, off, +/-, rotary), 3200K and 5600K, **Search** and **Forget Offline**.
- **Presets:** recall and save buttons for slots 1-10 (change the slot in the action to use others). Recall lights up while the preset matches; save lights up and shows RESAVE when the slot is used.
- **One section per fixture** (by DMX address): intensity and color temperature buttons and rotaries, plus color mode, HSI and RGB buttons where supported, and status buttons.

## Variables

Per fixture: model/name, IP, DMX address, universe, protocol, online, color mode, intensity, color temperature, green/magenta, hue, saturation and RGB. Plus counts of fixtures found and offline.

## Status Updates

The fixtures can't report their levels back, so variables and feedbacks show the last values **this connection** sent. If another Art-Net/sACN source controls the same fixtures, they'll be out of date.

## Development

Executing a `yarn` command should perform all necessary steps to develop the module, if it does not then follow the steps below.

The module can be built once with `yarn build`. This should be enough to get the module to be loadable by companion.

While developing the module, by using `yarn dev` the compiler will be run in watch mode to recompile the files on change.

## License

See [LICENSE](./LICENSE)
