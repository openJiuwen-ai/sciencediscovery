// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createTest } from '../test/support/tagged/compat.mjs';
import { prepareResearchPython } from '../test/api/research-python-runtime.mjs';
const {test,before}=createTest(import.meta.url,{tags:['category:st','tier:l2','os:linux','arch:amd64','arch:arm64','model:none','status:external']});
let python;before(async()=>{python=await prepareResearchPython('memory-graph',process.env.SCIENCE_ST_MEMORY_PYTHON,['test']);},{timeout:300000});
test('R2-CPY-018 actual Neo4j schema and repeated migration CLI preserve versioned graph identity',{timeout:180000},async()=>{
  let output;try{output=await promisify(execFile)(python,[fileURLToPath(new URL('../test/api/neo4j-export-journey.py',import.meta.url))],{timeout:170000,maxBuffer:2*1024*1024});}catch(error){output=error;}
  const report=output.stdout?.trim()?JSON.parse(output.stdout.trim()):{id:'R2-CPY-018',status:'BLOCKED',error:output.message};
  if(process.env.SCIENCE_ST_JOURNEY_REPORT)appendFileSync(process.env.SCIENCE_ST_JOURNEY_REPORT,JSON.stringify(report)+'\n');
  assert.equal(report.status,'PASS',JSON.stringify(report,null,2));
});
