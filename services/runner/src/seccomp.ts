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

import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const BPF_LD_W_ABS = 0x20;
const BPF_JMP_JEQ_K = 0x15;
const BPF_RET_K = 0x06;
const AUDIT_ARCH_X86_64 = 0xc000003e;
const AUDIT_ARCH_AARCH64 = 0xc00000b7;
const SECCOMP_RET_ALLOW = 0x7fff0000;
const SECCOMP_RET_ERRNO_EPERM = 0x00050001;
const SECCOMP_RET_KILL_PROCESS = 0x80000000;
export const SECCOMP_BASELINE_VERSION = "multiarch-v1-profile-aware";
/** Variant used when the Permission Epoch grants `domain-allowlist` network access. */
export const SECCOMP_NETWORK_VERSION = "multiarch-v1-egress-gateway";
/** Variant used for governed PTC executions (`AF_UNIX` sockets only). */
export const SECCOMP_PTC_VERSION = "multiarch-v1-ptc-af-unix";

const AF_UNIX = 1;
const SECCOMP_DATA_ARGS0_LO_OFFSET = 16;
const SECCOMP_DATA_ARGS0_HI_OFFSET = 20;

/**
 * Socket-family syscalls. The baseline denies them outright (`networkPolicy`
 * `none` is enforced by the kernel, not only by the empty network namespace);
 * the network variant allows them so the egress bridge and ordinary HTTP
 * clients can open sockets. Raw and packet sockets stay unreachable without
 * per-argument filtering because the sandbox runs with `--cap-drop ALL`, and
 * `AF_PACKET`/raw sockets require `CAP_NET_RAW`.
 */
const NETWORK_SYSCALLS = {
  arm64: [198, 199, 200, 201, 202, 203, 242],
  x64: [41, 42, 43, 49, 50, 53, 288],
} as const;

/**
 * Domain-bearing socket creation syscalls (`socket`, `socketpair`). In the
 * `ptc` variant these are permitted only when `args[0] === AF_UNIX` (1), so
 * sandboxed code can reach the bind-mounted PTC Unix socket while `AF_INET`,
 * `AF_INET6`, `AF_NETLINK`, etc. still fail with `EPERM`.
 */
const SOCKET_DOMAIN_SYSCALLS = {
  arm64: [198, 199],
  x64: [41, 53],
} as const;

// These calls are not needed by the Python science slice and expand the kernel attack surface.
const DENIED_X86_64_SYSCALLS = [
  41, 42, 43, 49, 50, 53, 101, 155, 165, 166, 167, 168, 169, 175, 176,
  246, 248, 249, 250, 272, 288, 298, 304, 308, 310, 311, 313, 321, 323,
  425, 426, 427,
] as const;

// AArch64 uses the asm-generic syscall table. Deny the same syscall intent as
// the x86_64 profile: network sockets, privilege/namespace escape surfaces,
// kernel module/keyring/kexec interfaces, cross-process memory, BPF, userfaultfd,
// and io_uring.
const DENIED_AARCH64_SYSCALLS = [
  39, 40, 41, 97, 104, 105, 106, 117, 142, 198, 199, 200, 201, 202, 203,
  217, 218, 219, 224, 225, 242, 265, 268, 270, 271, 272, 273, 280, 282,
  425, 426, 427,
] as const;

const SECCOMP_PROFILES = {
  arm64: {
    auditArchitecture: AUDIT_ARCH_AARCH64,
    deniedSyscalls: DENIED_AARCH64_SYSCALLS,
    filename: "seccomp-aarch64.bpf",
  },
  x64: {
    auditArchitecture: AUDIT_ARCH_X86_64,
    deniedSyscalls: DENIED_X86_64_SYSCALLS,
    filename: "seccomp-x86_64.bpf",
  },
} as const;

function instruction(code: number, jumpTrue: number, jumpFalse: number, value: number): Buffer {
  const result = Buffer.alloc(8);
  result.writeUInt16LE(code, 0);
  result.writeUInt8(jumpTrue, 2);
  result.writeUInt8(jumpFalse, 3);
  result.writeUInt32LE(value >>> 0, 4);
  return result;
}

type SupportedSeccompArchitecture = keyof typeof SECCOMP_PROFILES;

function seccompProfile(architecture: string) {
  const profile = SECCOMP_PROFILES[architecture as SupportedSeccompArchitecture];
  if (!profile) {
    throw new Error(`Runner seccomp baseline is unavailable for architecture ${architecture}`);
  }
  return profile;
}

/**
 * `network` allows socket-family syscalls for the audited egress bridge.
 * `npu` allows the same calls for CANN/TE Python-module initialization, but the
 * sandbox keeps its private network namespace and receives no egress bridge.
 * `ptc` allows only `AF_UNIX` socket creation so scripts can reach the
 * bind-mounted governed PTC bridge while keeping all other socket families
 * denied with `EPERM`.
 */
export type SeccompVariant = "baseline" | "network" | "npu" | "ptc";

function deniedSyscalls(architecture: string, variant: SeccompVariant): readonly number[] {
  const profile = seccompProfile(architecture);
  if (variant === "baseline") return profile.deniedSyscalls;
  const allowed = new Set<number>(NETWORK_SYSCALLS[architecture as SupportedSeccompArchitecture]);
  return profile.deniedSyscalls.filter((syscall) => !allowed.has(syscall));
}

export function baselineSeccompFilter(
  architecture: string = process.arch,
  variant: SeccompVariant = "baseline",
): Buffer {
  const profile = seccompProfile(architecture);
  const instructions = [
    instruction(BPF_LD_W_ABS, 0, 0, 4),
    instruction(BPF_JMP_JEQ_K, 1, 0, profile.auditArchitecture),
    instruction(BPF_RET_K, 0, 0, SECCOMP_RET_KILL_PROCESS),
    instruction(BPF_LD_W_ABS, 0, 0, 0),
  ];
  for (const syscall of deniedSyscalls(architecture, variant)) {
    instructions.push(
      instruction(BPF_JMP_JEQ_K, 0, 1, syscall),
      instruction(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO_EPERM),
    );
  }
  if (variant === "ptc") {
    // Allow socket/socketpair only when args[0] == AF_UNIX (hi32 == 0, lo32 == 1).
    // On syscall mismatch, jf=6 skips to the next check with A still holding nr.
    for (const syscall of SOCKET_DOMAIN_SYSCALLS[architecture as SupportedSeccompArchitecture]) {
      instructions.push(
        instruction(BPF_JMP_JEQ_K, 0, 6, syscall),
        instruction(BPF_LD_W_ABS, 0, 0, SECCOMP_DATA_ARGS0_HI_OFFSET),
        instruction(BPF_JMP_JEQ_K, 0, 2, 0),
        instruction(BPF_LD_W_ABS, 0, 0, SECCOMP_DATA_ARGS0_LO_OFFSET),
        instruction(BPF_JMP_JEQ_K, 1, 0, AF_UNIX),
        instruction(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO_EPERM),
        instruction(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW),
      );
    }
  }
  instructions.push(instruction(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW));
  return Buffer.concat(instructions);
}

export async function ensureSeccompFilter(
  dataDir: string,
  variant: SeccompVariant = "baseline",
  architecture: string = process.arch,
): Promise<string> {
  const profile = seccompProfile(architecture);
  const runtimeDirectory = resolve(dataDir, "runner-runtime");
  const path = resolve(
    runtimeDirectory,
    variant === "baseline"
      ? profile.filename
      : profile.filename.replace("seccomp-", `seccomp-${variant}-`),
  );
  await mkdir(runtimeDirectory, { recursive: true });
  // Every execution of the same variant publishes to this one path, and each
  // one then hands the file to bwrap to read. Writing in place would truncate
  // the inode a concurrent launch is already holding open, and bwrap would load
  // a program cut short mid-instruction: the kernel rejects that with
  // `prctl(PR_SET_SECCOMP) reported EINVAL` and the whole execution fails.
  // Renaming only swaps the directory entry, so a reader keeps the complete
  // file it opened.
  const staging = `${path}.${randomUUID()}`;
  await writeFile(staging, baselineSeccompFilter(architecture, variant), { mode: 0o600 });
  try {
    await rename(staging, path);
  } catch (error) {
    await rm(staging, { force: true });
    throw error;
  }
  return path;
}

export function ensureBaselineSeccompFilter(
  dataDir: string,
  architecture: string = process.arch,
): Promise<string> {
  return ensureSeccompFilter(dataDir, "baseline", architecture);
}
