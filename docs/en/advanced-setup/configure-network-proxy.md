# Configure the Network Proxy

This guide shows how to register a proxy on the settings page and make an LLM, a web tool, or an MCP server inherit the default, force a direct connection, or use a specified record. For policy resolution and outbound access, see [Network proxy](../developer-docs/network-proxy.md); for the API fields, see the [REST API reference](../reference/rest-api.md#proxy-configuration).

## Configure the model

A proxy record supports three sources:

| Type | Behavior | Intended use |
|---|---|---|
| `custom_url` | Uses an encrypted `http://`, `https://`, or `socks5://` URL | An enterprise supplies a fixed proxy address or a URL with credentials |
| `environment` | Reads `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY` (including lowercase forms) from the service process | Containers, systemd, or launch scripts inject a proxy uniformly |
| `system` | Reads manual Windows proxy settings or the GNOME HTTP/HTTPS proxy for the backend user | A Windows or GNOME Linux workstation |

Module strategies use one of these values:

- `inherit`: inherit the global default; this is the default strategy for LLM, web, and any MCP server not configured individually.
- `none`: connect directly and ignore the process proxy environment variables.
- `proxy:<id>`: select a proxy record from the registry.

The global default can only be `none` or `proxy:<id>`, to avoid recursive inheritance. A proxy record that is still referenced by the global default, a model or provider, web, an MCP server, or sandbox network access cannot be deleted; the referencing side must be changed first.

## Web configuration

Open **Settings → Network proxies**:

1. Under **Global settings**, set **Default policy** to **Do not use a proxy** or a registered proxy. Under **Proxy servers**, choose **Add proxy**, select **Custom URL**, **Environment variables**, or **System settings**, and save. Normally leave module policies at **Inherit global default**.
2. **Default policy** and module policies save immediately; adding or editing a **Proxy servers** entry, and adding or editing a **Bypass proxy** entry, each use their own **Save** button; removing a bypass entry saves immediately. **Test connection** in the **Proxy servers** header tests each registered proxy server (custom URL and environment-variable entries; system entries are skipped) against the download source, one request per row, with the result shown on that row. It does not save settings, prove model authentication, or prove that every destination is reachable.
3. Under **Module proxies**, **Built-in Web search and reading** and each MCP server have their own proxy selector; choose a proxy or **Inherit global default**. The entries are listed directly under **Module proxies**; there are no separate **Web policy** or **MCP policy** headings.
4. Edit or delete named proxies under **Proxy servers**; the page also keeps the comma-separated **Bypass proxy** list and module policies. Existing model-specific proxy policies stay stored and continue to apply when runs resolve them, but the current **Settings → Models** form does not expose a control for editing them. Referenced entries cannot be deleted until their references are changed.

Proxy list rows mask credentials; editing remains available to authenticated users. The authenticated settings API still supplies custom URLs to the editor; storage is encrypted. Do not share raw settings responses. Switching a record to `environment` or `system` deletes the old secret.

For environment entries, the authenticated settings response reports the effective variable names and configured/unconfigured/invalid status; credentials and query parameters are redacted. Lowercase variables take precedence, including an explicitly empty value. HTTP uses HTTP_PROXY then ALL_PROXY; HTTPS uses HTTPS_PROXY then ALL_PROXY. Local platform loopback HTTP/WebSocket traffic stays direct even with a broken outbound proxy.

## Installation, Runner environments and recovery

Before the UI exists, export `HTTP_PROXY` and `HTTPS_PROXY` (or `ALL_PROXY`) in the terminal or service that actually starts installation. A browser's system proxy does not prove the terminal inherited it. Build-time micromamba downloads use those variables; Built-in Runner setup/package installation takes the saved global route on each new operation. Version pins, SHA-256 and TLS checks remain enforced.

Saving does not interrupt an in-flight request. Environment variables belong to a running process: changing them in another terminal requires restarting the relevant service. Remote Runner environment operations also receive the global policy; in environment mode they resolve their own variables, not the API host's. A specified localhost proxy is rejected for remote Runner operations: use an address reachable remotely or the remote process environment. Proxy credentials are not stored in environment artifacts or injected into sandbox code.

An explicit proxy failure never silently falls back to direct access. Check the component/stage and underlying network error, correct the configuration, then retry the failed environment setup. Existing verified tools/caches are reused; there is no requirement to reinstall the application or clear all data. Outbound connectivity is not a startup gate, and proxy configuration does not grant sandbox network permission.

### URL protocols and authentication formats

- Plain HTTP proxy: `http://host:port`, for example `http://proxy.example.test:8080`.
- When the proxy server itself uses TLS: `https://host:port`, for example `https://proxy.example.test:8443`. The target website being HTTPS does not mean the proxy URL must use `https://`.
- SOCKS5 proxy: `socks5://host:port`, for example `socks5://proxy.example.test:1080`. The project currently uses Undici 8.12, whose SOCKS5 support is experimental but enabled end to end (the Windows desktop shell mirrors a system `socks=` entry to `ALL_PROXY=socks5://…` for the stack); `socks5h://` and other unverified protocols are not promised.
  - A SOCKS policy reaches child processes through `all_proxy` only: `pip`/`conda` (requests-based) reject a `socks5://` value in `http_proxy`/`https_proxy`, and `micromamba` (curl-based) reads `all_proxy` either way. The managed Python starter environment ships `pysocks`, which is the module pip's SOCKS support needs. The runner installs `pysocks` into a task environment cloned before this contract existed before its first SOCKS-routed `pip install` runs, so existing task environments do not need to be recreated. Offline-cache installs (`SCIENCE_AGENT_PACKAGE_CACHE_DIR`) expect the seeded cache to already carry `pysocks`; re-seed the cache before enabling a SOCKS policy on an offline host.
- Username/password authentication: `scheme://username:password@host:port`.

When the username or password contains URL-reserved characters such as `@`, `:`, `/`, `#`, `%`, or spaces, they must be percent-encoded first. For example, the username `research@team` and the password `p@ss:word` can be written as:

```text
http://research%40team:p%40ss%3Aword@proxy.example.test:8080
```

The example above is a synthetic format sample only. Do not record real credentials in documentation, command history, logs, or screenshots.
