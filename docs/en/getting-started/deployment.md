# Install ScienceDiscovery

Windows and macOS use the desktop installer. Once it finishes you just open the app: no browser and no local service access token to paste.

On Linux you download the prepackaged single-file build, start it from a terminal, and open the Desktop workbench in a browser.

The screenshots below show the Windows first-launch wizard, whose workspace and environment-preparation windows are currently Chinese-only. The sign-in and model pages that follow use the app language.

## Prerequisites

### Windows

- Windows x64;
- about 2.6 GB of free space for the installation;
- 5 GB or more for the data directory, which prepares the Python runtime on first launch;
- at least one model provider API key (you can also sign in with a Huawei account and use credits instead).

### Linux

- glibc-based Linux on x86_64 or aarch64; musl-based distributions such as Alpine Linux cannot run this build;
- the full Linux payload (bundled Node.js, CPython, micromamba, and the embedded Hyperbot worker with its native Python extensions) requires glibc 2.28+ and a compatible libstdc++;
- Bubblewrap 0.6+, 0.8+ recommended, with unprivileged user namespaces enabled (Debian 11 ships 0.4.1, which is too old);
- network access on first launch to prepare the runtime dependencies;
- at least one model provider API key.

### macOS

- Apple Silicon (M-series) Mac; macOS 14 or later;
- at least one model provider API key (you can also sign in with a HUAWEI account and use credits instead).

## First-launch setup on Windows

The first launch walks through three steps: pick the workspace directory, prepare the runtime, then sign in or configure a model. You only go through it once.

### Choose the research workspace

The first launch opens the setup window. Artifacts, intermediate results and the runtime environment all live in this directory.
The default is `C:\Users\<your user name>\AppData\Local\ScienceDiscovery`, and the window shows **目录可写** (directory writable)
plus the free space on that drive (5 GB or more is recommended). Confirm and select **下一步** (Next).

![Choose the research workspace](../../images/install/win-07-workspace.png)

### Wait while the environment is prepared

The first launch prepares the Python runtime and its dependencies inside the data directory, which can take
a few minutes up to a quarter of an hour depending on disk speed and antivirus software. You can minimize
the window; the preparation is not interrupted and the window shows the remaining time.

![Preparing the work environment](../../images/install/win-08-preparing.png)

### Sign in or configure a model

Once the environment is ready you land on the account sign-in page:

- **Continue with HUAWEI ID** to get credits and use models for free with those credits;
- **Skip for now and configure a custom model** to use your own provider API key.

![Account sign-in](../../images/install/win-09-login.png)

Choosing **Skip for now and configure a custom model** opens **Custom model setup**:

- pick a preset provider under **Provider type** (DeepSeek, Moonshot Kimi, Zhipu GLM, Z.AI, MiniMax, Alibaba Cloud
  Model Studio, OpenAI, Anthropic, Google Gemini, SiliconFlow, OpenRouter, Ollama, and others);
- for a self-hosted or relay service choose **Custom (enter the address yourself)** and fill in **API protocol**,
  **Base URL**, **API key** and **Model name**;
- **Refresh list** fetches the available models again, and **Test timeout (seconds)** caps how long the connectivity test waits.

![Custom model setup](../../images/install/win-10-model.png)

![Provider type](../../images/install/win-10b-provider-list.png)

![A custom provider](../../images/install/win-11-provider-custom.png)

Select **Test and continue** when the fields are filled in. After the test passes, select **Save and enter the workspace** to save the configuration and open the main window.

![Main window](../../images/install/win-12-home.png)

## Install and first start on macOS

1. Download `ScienceDiscovery-<version>-mac-arm64.dmg` from the [official download page](https://sciencediscoveryai.com/) (select **Download ScienceDiscovery**) or the [Releases page](https://github.com/openJiuwen-ai/sciencediscovery/releases).
2. Open the DMG and drag ScienceDiscovery into **Applications**.
3. If macOS blocks the first launch, allow it in **System Settings → Privacy & Security**.
4. The first launch follows the same steps as Windows: choose the workspace (default `~/Library/Application Support/ScienceDiscovery`), wait for the environment, then sign in with HUAWEI ID or configure a custom model. The sign-in and model pages follow the app language.

> Only the Apple Silicon (ARM64) build is published; Intel Macs are not supported.

## Install and start on Linux

### Install Bubblewrap

```bash
sudo apt-get install -y bubblewrap   # Debian / Ubuntu
# Or
sudo dnf install -y bubblewrap       # Fedora / RHEL / openEuler
```

### Download the build

Download the file matching your architecture from the [official download page](https://sciencediscoveryai.com/) (select **Download ScienceDiscovery**) or the [Releases page](https://github.com/openJiuwen-ai/sciencediscovery/releases):

```text
ScienceDiscovery-<version>-linux-x86_64
ScienceDiscovery-<version>-linux-aarch64
```

Keep it on a local disk (for example in your home directory), not on a network share or inside an archive.

### Start the service

In the directory that holds the download:

```bash
mv ScienceDiscovery-*-linux-"$(uname -m)" ScienceDiscovery
chmod +x ./ScienceDiscovery
./ScienceDiscovery serve
```

The first `serve` prepares some runtime dependencies and therefore needs network access; later launches reuse
the prepared environment. For offline hosts, prepare the data directory on a connected machine first, or point
the package sources at a mirror you can reach — see the [configuration reference](../reference/configuration.md).

### Open the interface

Open <http://127.0.0.1:4310>. If prompted, paste the local service access token from
`<data-dir>/secrets/auth-token` (default `.sciencediscovery-data/secrets/auth-token`) into the connection page and
save it. If `SCIENCE_AGENT_AUTH_TOKEN` is set, use that configured value. The printed `Open to sign in` URL is an
optional shortcut; startup logs are not required.

If ScienceDiscovery runs on a remote host, forward the port over SSH instead of exposing the service publicly:

```bash
ssh -N -L 4310:127.0.0.1:4310 <user>@<remote-host>
```

Then open <http://127.0.0.1:4310> in your local browser.

### Common commands

```text
ScienceDiscovery serve [options]        Start the Desktop client, control API and sandbox runner
ScienceDiscovery run [input] [options]  Submit an agent task to a running serve
ScienceDiscovery extract --to <dir>     Unpack the bundled runtime without starting it
ScienceDiscovery update [options]       Check for and install a newer build (Linux binary)
ScienceDiscovery version                Print the release and bundled runtime versions
ScienceDiscovery help                   Show all commands and options
```

The most used startup options:

| Option | Effect |
| --- | --- |
| `--data-dir <path>` | Data directory |
| `--host <address>` | Web/API listen address |
| `--port <port>` | Web/API port |
| `--runner-port <port>` | Loopback runner port (default 4311) |
| `--env-file <path>` | Read environment variables from a file |
| `--skip-sandbox-check` | Start the UI even when the sandbox is unavailable; code execution is then disabled |

The service listens on the loopback interface only. If you must expose it, configure a dedicated auth token first
and keep the network trusted.

## HUAWEI account sign-in

Signing in with a HUAWEI ID is optional: a local access token or a custom model provider works without it. The
default configuration points at the public account service. Distributables that CI builds — the Docker image, the
binary release and the Windows/macOS installers — carry that value already, so installing one needs no extra setup.

The account service source is not part of this repository, and the public deployment is the default. The address
comes from two variables, both read from the root `.env`: `SCIENCE_AGENT_ACCOUNTS_URL` (checked by the local API at
runtime) and `VITE_ACCOUNTS_API` (inlined into the Desktop bundle at build time). Point both at another
deployment to switch; leave `SCIENCE_AGENT_ACCOUNTS_URL` empty to disable sign-in; changing `VITE_ACCOUNTS_API` needs
a rebuild, and Docker passes it as `docker compose build --build-arg VITE_ACCOUNTS_API=...`.

## Troubleshooting

### The installer asks for administrator rights

Only **Install for all users** needs elevation. Choose **Install for me only** to install with a normal user account.

### The installer stays on its loading window

That is the package verifying and unpacking itself and usually takes seconds. If it never advances, copy the
installer to a local disk (not a network share or inside an archive) and run it again.

### The first launch prepares the environment for a long time

The first launch downloads and unpacks the Python runtime and the scientific packages. Real-time scanning by
antivirus software makes this much slower; add the install and data directories to its exclusions. Later
starts take a few seconds.

### The model connection test fails

Check, in order: that the API key is valid, that the **Base URL** includes the right path (often ending in `/v1`),
that the **Model name** matches the provider's own name, and that this machine can reach the service. For a proxy,
see [Configure a network proxy](../advanced-setup/configure-network-proxy.md).

### Change the workspace directory

The desktop app has no data-directory control in **Settings**: the folder chosen in the first-run setup is recorded and fixed at each launch, and changing it inside the app is not supported. To move state, quit the app, move the data directory as a whole, and point the launch configuration at the new location (`SCIENCE_DISCOVERY_DATA_DIR` for source and `ScienceDiscovery serve` launches — see the [configuration reference](../reference/configuration.md)); the desktop installer does not offer a data-directory switch.

### Uninstall

- Windows: open **Windows Settings → Apps → Installed apps**, find ScienceDiscovery and uninstall it. The uninstaller keeps user data (interface settings, runtime environments and secrets, agent instance data) by default; only the optional data-deletion checkbox (同时删除用户数据) removes the data directory as well.
- macOS: open **Help → 卸载与数据清理…** (Uninstall and data cleanup…) from the app menu. Moving the app to the Trash keeps data; use **删除全部用户数据…** in that dialog to remove it (irreversible).
- Linux: remove the `ScienceDiscovery` binary; delete the data directory (default `.sciencediscovery-data`, or the directory chosen at first start/`--data-dir`) to remove state as well.

Removing the app itself leaves your project files in place; confirm the data directory and workspace paths before any deep cleanup.

### Linux reports a missing `bwrap`

Install Bubblewrap as described above, then check:

```bash
bwrap --version
```

### Linux code execution fails with `could not build a sandbox`

Check the sandbox conditions before changing any system setting:

```bash
sysctl kernel.unprivileged_userns_clone
sysctl kernel.apparmor_restrict_unprivileged_userns
```

Some kernels do not expose one of these keys, which is normal. If `kernel.unprivileged_userns_clone` exists and is
`0`, unprivileged user namespaces are disabled; enable them and retry, or ask the system administrator.
If the AppArmor key is `1` and the error is a permission failure, confirm AppArmor is active with `sudo aa-status`,
then follow the [Ubuntu AppArmor note](https://discourse.ubuntu.com/t/understanding-apparmor-user-namespace-restriction/58007)
to give bwrap a profile. The mechanism is described in
[sandbox execution](../developer-docs/sandbox-execution.md).

Code execution can still fail while `/health` returns `ok`; in that case trust the sandbox error in the startup log.

### Linux: the browser says the token is invalid

Read the current token from `<data-dir>/secrets/auth-token`, or use the `SCIENCE_AGENT_AUTH_TOKEN` value, and paste
it into the connection page. Make sure it is the **local service access token**, not a model API key.

## Where to go next

With the installation done, follow the [end-to-end walkthrough](quick-start.md) to take one complete task through
statistics, external evidence, review and tracing.
