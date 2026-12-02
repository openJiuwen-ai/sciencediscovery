// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
// [W33-0] Boot timeline anchor for the api Node process. ESM hoists and
// resolves every import below before any statement here runs, so the only
// way to timestamp "before the heavy module graph loads" is to make the
// timestamp itself the FIRST statement of the FIRST module ESM evaluates —
// which is this file, the process entry. Printing before `./http/index.js`
// (the heavy graph) is even fetched brackets the 13th package's ~5.2s dark
// segment between the stack's spawn of this process and `service_started`
// into (spawn→entry0: node + graph load) vs (entry0→service_started: boot
// logic). The line must stay ABOVE every other import: a module-level
// console.log placed under the imports still runs before they resolve.
// Purely observational — no behavior, no failure path. (Lives in the entry
// module rather than its own file so the changed-path inventory does not
// gain a source with no test mapping.)
console.log(`[boot-timeline] entry0 ${new Date().toISOString()}`);
import { shortErrorMessage } from "@sciencediscovery/operational-logging";
import { closeApiServer, startApiServer } from "./http/index.js";
import { apiLog } from "./logging.js";
export * from "./http/index.js";
const isMain = process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;
if (isMain) {
    // The monitor observes both uncaught exceptions and unhandled rejections
    // without suppressing Node's normal fatal-exception behavior.
    process.on("uncaughtExceptionMonitor", (error, origin) => {
        apiLog.error("uncaught_process_error", {
            errorMessage: shortErrorMessage(error),
            origin,
        });
    });
    startApiServer().then((server) => {
        let shutdownStarted = false;
        const onSigterm = () => {
            if (shutdownStarted)
                return;
            shutdownStarted = true;
            apiLog.info("service_shutdown_started", { signal: "SIGTERM" });
            const timeout = setTimeout(() => {
                apiLog.error("service_shutdown_timed_out", { signal: "SIGTERM", timeoutMs: 15_000 });
                process.exit(1);
            }, 15_000);
            void closeApiServer(server).then(() => {
                clearTimeout(timeout);
                apiLog.info("service_shutdown_completed", { signal: "SIGTERM" });
                process.off("SIGTERM", onSigterm);
                process.exit(0);
            }).catch((error) => {
                clearTimeout(timeout);
                apiLog.error("service_shutdown_failed", {
                    errorMessage: shortErrorMessage(error),
                    signal: "SIGTERM",
                });
                process.off("SIGTERM", onSigterm);
                process.exit(1);
            });
        };
        process.on("SIGTERM", onSigterm);
    }).catch((error) => {
        apiLog.error("service_start_failed", { errorMessage: shortErrorMessage(error) });
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
    });
}
