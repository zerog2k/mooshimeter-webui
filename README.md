# Mooshimeter Web UI

> **Disclaimer:** This is an independent, unofficial project. It is not
> affiliated with, endorsed by, sponsored by, or supported by Mooshim
> Engineering, the manufacturer of the Mooshimeter. "Mooshimeter" and related
> names and marks are the property of their respective owners. Use this
> software at your own risk; it is provided as-is, without warranty of any kind.

A single-file Web Bluetooth meter for Config Tree firmware. Connect to read and verify the tree, then select **Start live** to stream both channels. Use the input and range controls to change acquisition, and the chart controls to inspect or record readings.

When connected, the Connection panel shows the device name, browser-scoped Bluetooth ID (Web Bluetooth does not expose the hardware MAC address), PCB version, and battery voltage. Advanced device actions include shipping mode.

![Screenshot of the Mooshimeter Web UI](screenshot-webui.png)

**Live demo:** <https://zerog2k.github.io/mooshimeter-webui/>

Numeric displays use three decimal places with aligned signs and decimal points. Hover over a chart trace to see the nearest recorded sample. The **Math options** selector controls the third readout, strip-chart trace, statistics and Math rows in the CSV. Display smoothing defaults to Off. Light (250 ms) and Strong (1 s) use exponential smoothing for numeric readouts and the strip chart. Statistics, CSV, waveform capture, and continuity use the original samples.

- **Real Power** is selected by default. It shows the firmware’s `REAL_PWR` in W with current on CH1 and voltage on CH2.
- **Apparent Power** multiplies the magnitudes of paired current and voltage readings and displays VA. **Power Factor** divides real power by apparent power. For AC, both channels use RMS. For DC, both channels use mean values. Clear relative zero before using either calculation. Scalar notifications have no shared capture ID, so these calculations only use readings that arrived close together.
- **Thermocouple K** requires Auxiliary voltage DC on CH1, Internal temperature on CH2, and both offsets cleared. The app compensates for the cold junction using the NIST Type K reference curve and reports °C. Choosing a Math option leaves the meter’s input settings in your control. [OEM math options](https://github.com/mooshim/Mooshimeter-IOSApp/blob/d076a307ad9742523689f05b0df209adf6f424e1/Mooshimeter/MooshimeterDevice.m#L158-L245) · [NIST Type K reference](https://nvlpubs.nist.gov/nistpubs/Legacy/MONO/nistmonograph175.pdf#page=171)

## Build and replay

Use Node.js 22 or newer. The build and tests use Node’s built-in APIs.

```sh
node build.mjs
node --test
```

### Docker

If you prefer not to install Node.js locally, the included `Dockerfile` and `compose.yaml` run the same commands in a Node 22 container:

```sh
docker compose run --rm test    # run the test suite
docker compose run --rm build   # rebuild index.html
docker compose up serve        # host index.html on http://127.0.0.1:8765/
```

On Linux, pass your user and group IDs before running the build so the regenerated `index.html` is not owned by root: `DOCKER_UID=$(id -u) DOCKER_GID=$(id -g) docker compose run --rm build`.

The build writes `index.html` at the project root with inline JavaScript and CSS and no external runtime assets. Tests use an independently generated synthetic tree, the compressed tree exported by a physical meter, and a simulated GATT adapter for the bundled app.

## Run locally

In the project directory on macOS or Linux run `python3 -m http.server 8765 --bind 127.0.0.1`. On Windows with the Python launcher use `py -3 -m http.server 8765 --bind 127.0.0.1`. Open [the local page](http://127.0.0.1:8765/) in a browser that supports Web Bluetooth and allow Bluetooth access if prompted. The server serves the static file on loopback and works without internet access. Device permission is granted separately for each origin.

## GitHub Pages

The workflow in `.github/workflows/pages.yml` tests the project, builds `index.html`, and deploys it to GitHub Pages on every push to `main`. In the repository settings, set **Pages → Build and deployment → Source** to **GitHub Actions** once. The site is then served over HTTPS at `https://<owner>.github.io/<repo>/`.

## Test with a meter

1. Click **Connect** and select the meter. If the chooser is empty, close it and try **Connect by name**. Wait for **Config Tree CRC32 verified by the meter**. The last verified tree remains downloadable under **Config Tree** after disconnect. Its JSON includes the exact compressed bytes and the decoded node names, paths, IDs and types.
2. Click **Start live**. Check that CH1 and CH2 update and show their active units. Use **Math options** to choose the third readout. If the meter is logging to microSD, stop logging in the meter app before starting live acquisition or changing settings. The web UI leaves onboard logging alone.
3. Change one range or change the sample depth. Check that the requested control is confirmed and that the readings resume. Test **Zero** and **Clear zero** with a stable reference reading. Continuity tone is optional and starts only after **Enable continuity tone**. The browser silences it on stale readings or when the page is hidden.
4. With two linear electrical inputs and the offsets cleared, select **Waveform**, then **Capture**. The meter acquires one block per channel at the confirmed rate and depth. The traces share a relative time scale. CSV waveform timestamps are estimates. Use **Strip chart** to resume live numeric streaming.
5. Click **Record CSV** before collecting data, then **Stop recording** and **Download CSV**. Recording includes valid readings, quality changes, and setting or connection gaps. **Hold chart** freezes the display while recording continues. A session can store up to 50,000 CSV rows in memory and is available until a new recording or page reload.
6. Test **Stop live** and disconnect. An unexpected loss during foreground live acquisition attempts a bounded reconnect and re-verifies the tree before starting numeric streaming again. Pending setting changes are not replayed.

## Validation status

The physical meter completed the loopback handshake and JSON export. Its tree contains 93 nodes, and Python’s ZLIB independently confirmed CRC32 `0x14795C4A` over 432 compressed bytes.

A real-meter check exercised continuity and DC voltage. The voltage-only CSV contained 65 live CH2 readings averaging about 8.735 V. Real-meter verification of waveform export, relative zero, reconnect, loaded power and Type K measurements remains open. Windows testing and GitHub Pages validation are deferred.

The automated suite exercises live acquisition, verified setting changes, zeroing, waveform scaling and analysis restoration, logging protection, display formatting, chart hover, and CSV export. Remote microSD log download is outside the current implementation. See [DESIGN.md](DESIGN.md) for protocol and release gates.

## License

This project is released under the [MIT License](LICENSE). It is provided "as is", without warranty of any kind, express or implied, and without any liability for damages or data loss. See the license text for the full terms.
