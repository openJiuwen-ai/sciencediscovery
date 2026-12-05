// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { BUILTIN_SPECIALISTS, validateBuiltinSpecialistSkills } from "../packages/specialist/src/builtins.js";
import { BUNDLED_SKILL_IDS } from "../packages/specialist/src/bundled-skills.js";
import { validateSkillMarkdown, validateSkillSourceMetadata } from "../packages/specialist/src/skill-markdown.js";

const root = resolve(process.cwd(), "skills");
const directories = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
if (JSON.stringify(directories) !== JSON.stringify([...BUNDLED_SKILL_IDS].sort())) throw new Error("Bundled skill registry differs from skills/ directories");
const mappingErrors = validateBuiltinSpecialistSkills(BUILTIN_SPECIALISTS, new Set(directories));
if (mappingErrors.length) throw new Error(mappingErrors.join("\n"));
for (const id of directories) {
  const files = new Map<string, Buffer>();
  async function read(directory: string): Promise<void> {
    for (const entry of await readdir(resolve(root, id, directory), { withFileTypes: true })) {
      const path = directory ? `${directory}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new Error(`${id}/${path}: symbolic links are not package resources`);
      if (entry.isDirectory()) await read(path);
      else if (entry.isFile()) files.set(path, await readFile(resolve(root, id, path)));
    }
  }
  await read("");
  const main = files.get("SKILL.md");
  if (!main) throw new Error(`${id}: missing SKILL.md`);
  validateSkillSourceMetadata(main, id);
  const errors = validateSkillMarkdown(files);
  if (errors.length) throw new Error(`${id}: ${errors.join("; ")}`);
}
console.log(`Bundled skills passed (${directories.length} packages, ${BUILTIN_SPECIALISTS.length} specialist mappings).`);
