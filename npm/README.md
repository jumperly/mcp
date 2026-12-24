# @jumperly/mcp

The MCP server of [Jumperly](https://jumperly.dev), a circuit editor and microcontroller simulator
in the browser. It lets your AI agent (Claude Code, Claude Desktop, Cursor, VS Code, Codex or another
MCP client) work in the Jumperly editor open in your browser: find parts, place and wire them, write
Arduino, ESP-IDF, Pico SDK, Rust or MicroPython code, load a ready firmware file, build and run the simulation,
pause and resume it (also for a set device time), read the Serial output, press buttons and take a
picture of a display's screen. The tools run in the editor tab, so you watch the circuit appear on
the canvas and can step in at any time; every change the agent makes to the circuit is a step you
can undo.

No account, no API key, no settings: Node.js 22 or newer and a browser. The site has a page about
the server: [jumperly.dev/mcp](https://jumperly.dev/mcp/).

## Usage

Add the server to your agent once; the agent starts it by itself. Claude Code:

```sh
claude mcp add --transport stdio jumperly -- npx -y @jumperly/mcp
```

A client with a JSON configuration (Cursor and most others):

```json
{
  "mcpServers": {
    "jumperly": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@jumperly/mcp"]
    }
  }
}
```

The file, its place and the fields each client wants (Claude Desktop takes the entry without
`type`, VS Code with Copilot adds `"tools": ["*"]`, Codex has a TOML table), the tool time limit to
raise and the Windows notes are in the [setup guide](https://github.com/jumperly/mcp#install).

## Pairing

On the first call the bridge opens the pairing link in your browser; the editor asks **Connect an AI
agent?** and you choose **Allow**. The pairing code (26 random characters) is kept in
`~/.jumperly/mcp.json`, readable only by you, and never goes over the network: the bridge and the
tab prove to each other that they know it. From then on the tab connects by itself whenever the
editor is open and the agent's bridge runs.

```sh
npx -y @jumperly/mcp --link       # print the pairing link
npx -y @jumperly/mcp --new-code   # a new pairing code (paired tabs have to pair again)
npx -y @jumperly/mcp --help
npx -y @jumperly/mcp --version
```

Everything except MCP (these commands' output, errors, the log) goes to stderr.

## MicroPython

Ask the agent to run MicroPython 1.29.0 on ESP32, ESP32-S3, ESP32-C3, ESP32-C6, ESP8266 (ESP-12F,
ESP-01S), Raspberry Pi Pico, Pico W, Pico 2 or Pico 2 W. It selects `micropython` with `set_framework`, edits `main.py` with `write_file`
and calls `run_simulation`. Use `boot.py` for startup and `lib/` for modules. The agent can use
`read_serial` and `send_serial` (with `lineEnding` set to `cr`) for the Python REPL.

`check_python` checks the syntax without running anything. `search_packages`, `install_package` and
`remove_package` manage packages of the official MicroPython index (mip) in `lib/`. PyPI, pip and
`.mpy` files are not supported. Wi-Fi in MicroPython works on the ESP32 boards. ESP8266, Pico W and
Pico 2 W run without a network, and Bluetooth is not simulated for MicroPython. The simulator
automatically loads the bundled firmware for each supported board.

## ESP-IDF from source

Ask the agent to build an ESP-IDF 5.5.5 or 6.1.1 project for ESP32, ESP32-S3, ESP32-C3 or ESP32-C6.
It selects `esp-idf` and the version (`idfVersion`, separately for each board) with `set_framework`, edits `app_main` in `main/main.c` with `write_file`,
then calls `run_simulation` and checks `get_status`. The example prints to UART0.
No local SDK is required.

Without CMake files, Jumperly builds C and C++ under `main/` and generates them. A project can also bring
its own `CMakeLists.txt` files, `components/`, `sdkconfig.defaults` and embedded files. The server reads
the supported declarations and never runs CMake code of the project, so arbitrary CMake is not
supported. `check_cmake` and `check_sdkconfig` name problems by file and line, `get_build_config` shows
the resulting configuration, and `get_build_overrides` explains what the board or the builder replaces,
for example another `IDF_TARGET`. These tools only read.

`search_components`, `list_components`, `install_component`, `update_components` and `remove_component`
manage the components of `idf_component.yml`: from the ESP Component Registry, from public GitHub
repositories and from folders of the project. With `preview: true` the agent shows a change before it makes
exactly that one. A commit of GitHub new to the build server needs a signed-in person.

A previously uploaded firmware file runs until `remove_firmware`. Switching back to `arduino`
keeps your source files.

## Pico SDK from source

Ask the agent to build a C or C++ program for the Pico SDK 2.1.1 on Raspberry Pi Pico, Pico W, Pico 2 or
Pico 2 W. It selects `pico-sdk` with `set_framework` and gets `main.c` with a working example, edits the
`.c`, `.cpp` and `.h` files of the project root with `write_file`, calls `run_simulation` and reads
what `printf` sends over USB with `read_serial`. `get_part` lists the SDK libraries the build links.
There is no network and no lwIP. The Arduino sketch stays in the project for the way back.

## Rust

Ask the agent to build a Rust project for one of these boards: NodeMCU-32S (ESP32),
ESP32-S3-DevKitC-1, YD-ESP32-S3 or XIAO ESP32S3 (ESP32-S3), ESP32-C3-DevKitM-1, ESP32-C3-DevKitC-02,
ESP32-C3 Super Mini or XIAO ESP32C3 (ESP32-C3), XIAO ESP32C6 (ESP32-C6), Raspberry Pi Pico or Pico W
(RP2040), Pico 2 or Pico 2 W (RP2350). It selects `rust` with `set_framework` and gets a working Cargo project,
edits `Cargo.toml` and the `.rs` files with `write_file`, calls `run_simulation` and reads the output with
`read_serial`. No local toolchain is required. The ESP32 boards are built on esp-hal 1.3.0: with
stable Rust 1.100.1 for ESP32-C3 and ESP32-C6, and with Espressif's build of Rust 1.100.0 (esp-rs
1.100.0.0) for ESP32 and ESP32-S3. The Pico boards are built with stable Rust 1.100.1 for their Arm
cores, Cortex-M0+ of the RP2040 and Cortex-M33 of the RP2350, on embassy-rp 0.10.0 (Embassy) or on the
HAL of the chip, rp2040-hal or rp235x-hal.

The project is `no_std`. The build has no network, so the dependencies are crates of a fixed list in
pinned versions. `check_cargo` lists them and checks the project without a build, naming a problem
by file, line and column. `build.rs`, procedural macros of the project, workspaces and `git` or
`path` dependencies are not supported. Wi-Fi and Bluetooth are not available from Rust.

## Security

- The bridge listens on `127.0.0.1` only (port 3010 by default) and checks the `Host` and `Origin` of every
  connection: other websites cannot reach it.
- On Linux and macOS the pairing link is not put on a command line, which other users of the
  computer could read: the browser opens a page only you can read (`jumperly-open-<random>.html` in
  your home directory), removed after 2 minutes. Versions before 0.1.2 did put it there: after one
  of them on a shared computer, close every agent session, run
  `npx -y @jumperly/mcp@latest --new-code` and start the sessions again.
- A tab connects only after you allowed the agent in this browser, and you can turn the agent off
  or forget it in the editor's agent menu at any time.
- The agent works only with the project open in the tab, its build and its simulation: no tools for
  your account, your other projects, sharing or export.
- The bridge reads a file of your disk in one case only: the agent calls `load_firmware` with the
  absolute path of a firmware image (`.bin`, `.elf`, `.uf2` or `.hex`, at most 32 MiB; no Windows
  network paths, written out or behind a link). The file goes to the editor tab on your computer
  and stays in the storage of your browser; it is not sent to the Jumperly server.
- No telemetry. The only request the bridge makes by itself is
  `GET https://app.jumperly.dev/agent-tools.json` (the tool list) when the agent connects.

## More

The tools, the settings (`JUMPERLY_MCP_PORT`, `JUMPERLY_APP_URL` and others), several agent
sessions at once, undo and Restore, and troubleshooting:
[github.com/jumperly/mcp](https://github.com/jumperly/mcp).

## Source and license

MIT license; the licenses of the bundled third-party packages are in
`dist/THIRD-PARTY-NOTICES.txt`.
