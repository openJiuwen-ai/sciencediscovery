#!/usr/bin/env python3
"""Offline scientific CLI journeys. Run with --case ID; no production imports.

Each scenario invokes the documented product CLI in a separate process and
checks its exit status and user-consumable files. stdout is a numbered JSON
journey report; dependency omissions are BLOCKED (exit 78), never passes.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import importlib.util
import json
import os
import re
from pathlib import Path
import subprocess
import sys
import tempfile
import traceback

REPO = Path(__file__).resolve().parents[2]
ANTIBODY = REPO / "skills/antibody-design/scripts"
POCKET = REPO / "skills/structure-pocket-inspection/scripts/inspect_pdb.py"
ENGINEER = REPO / "skills/code-engineer/scripts/execute.py"
STEPS = []


class Blocked(RuntimeError):
    pass


def require(*modules):
    missing = [name for name in modules if importlib.util.find_spec(name) is None]
    if missing:
        raise Blocked("Missing preinstalled Python dependencies: " + ", ".join(missing))


def run(script, *args, cwd, code=0, env=None):
    command = (["bash"] if str(script).endswith(".sh") else [sys.executable]) + [str(script), *map(str, args)]
    result = subprocess.run(command, cwd=cwd, env={**os.environ, "PYTHONUTF8": "1", "PIP_NO_INDEX": "1", **(env or {})},
                            capture_output=True, text=True, timeout=90)
    STEPS.append({"step": len(STEPS) + 1, "command": command, "expected_exit": code,
                  "actual_exit": result.returncode, "stdout": result.stdout[-12000:], "stderr": result.stderr[-12000:]})
    assert result.returncode == code, STEPS[-1]
    return result


def put(path, text="fixture\n"):
    path.parent.mkdir(parents=True, exist_ok=True); path.write_text(text); return path


def manager_config(p, **overrides):
    config = {"workspace": "antibody_pipeline", "num_designs": 2, "run_name": "owned", **overrides}
    path = put(p / "config.json", json.dumps(config))
    return path, p / "antibody_pipeline/runs/owned"


def manager_init(p):
    run(ANTIBODY / "antibody_pipeline_manager.py", "init", "--workspace", "pipeline", "--num-designs", 2,
        "--run-name", "first", "--target-pdb", "inputs/target.pdb", cwd=p)
    assert {x.name for x in (p / "pipeline").iterdir()} == {"helpers", "inputs", "models", "runs", "config.json"}
    assert json.loads((p / "pipeline/config.json").read_text()) == {"workspace": "pipeline", "num_designs": 2,
        "run_name": "first", "target_pdb": "inputs/target.pdb", "framework_pdb": "", "force": False}


def manager_escape(p):
    cfg, _ = manager_config(p, ckpt="../outside/checkpoint.ckpt")
    r = run(ANTIBODY / "antibody_pipeline_manager.py", "validate", "--config", cfg, cwd=p, code=2)
    assert "ckpt escapes the selected Runner workspace" in r.stdout and "valid: False" in r.stdout
    assert not (p.parent / "outside/checkpoint.ckpt").exists()


def manager_incomplete(p):
    cfg, root = manager_config(p)
    for i in range(2): put(root / f"01_rfdiffusion/output_{i}.pdb")
    put(root / "02_proteinmpnn/one_dldesign_0.pdb")
    r = run(ANTIBODY / "antibody_pipeline_manager.py", "status", "--config", cfg, "--json", cwd=p, code=1)
    got = json.loads(r.stdout[r.stdout.index("{"):])
    assert got["stage"] == "proteinmpnn" and got["complete"] is False
    assert got["counts"] == {"rf_pdb": 2, "proteinmpnn_pdb": 1, "protenix_json": 0, "protenix_confidence": 0}


def completed_tree(root):
    for i in range(2):
        for name in (f"01_rfdiffusion/output_{i}.pdb", f"02_proteinmpnn/d{i}_dldesign_0.pdb",
                     f"03_protenix_input_json/d{i}.json", f"03_protenix_input_json/d{i}.chain_map.json",
                     f"04_protenix_output/d{i}/seed_42/predictions/d{i}_summary_confidence_sample_0.json"):
            put(root / name, "{}")


def manager_complete(p):
    cfg, root = manager_config(p); completed_tree(root)
    r = run(ANTIBODY / "antibody_pipeline_manager.py", "status", "--config", cfg, "--json", cwd=p, code=1)
    assert json.loads(r.stdout[r.stdout.index("{"):])["stage"] == "screening"
    put(root / "05_screening/protenix_screening_report.md", "# Report\n")
    r = run(ANTIBODY / "antibody_pipeline_manager.py", "status", "--config", cfg, "--json", cwd=p)
    got = json.loads(r.stdout[r.stdout.index("{"):])
    assert got["stage"] == "complete" and got["complete"] is True
    assert all(x["have"] == 2 and x["pct"] == 100 for x in got["progress"].values())


def manager_manifest(p):
    cfg, root = manager_config(p); workspace = p / "antibody_pipeline"
    cif = put(root / "04_protenix_output/design/model.cif", "data_fixture\n")
    put(root / "05_screening/protenix_screening_report.md", "# report\n")
    put(root / "05_screening/protenix_screening_summary.csv", "protenix_model_cif\n" + str(cif) + "\n" + str(cif) + "\n" + str(root / "absent.cif") + "\n")
    output = p / "manifest.txt"
    run(ANTIBODY / "antibody_pipeline_manager.py", "artifact-manifest", "--config", cfg, "--output", output, cwd=p)
    got = output.read_text().splitlines()
    assert len(got) == len(set(got)) == 3
    assert set(got) == {x.relative_to(workspace).as_posix() for x in [cif, root / "05_screening/protenix_screening_report.md", root / "05_screening/protenix_screening_summary.csv"]}
    assert all((workspace / x).is_file() for x in got)


def prediction(p, *, mapping=True):
    root = p / "04_protenix_output"; pred = root / "design/seed_42/predictions"
    cif = "loop_\n" + "\n".join("_atom_site." + x for x in ["group_PDB", "id", "label_atom_id", "label_asym_id", "label_seq_id", "Cartn_x", "Cartn_y", "Cartn_z", "B_iso_or_equiv"]) + "\nATOM 1 CA A 1 0 0 0 80\nATOM 2 CA B 1 1 0 0 70\n"
    for sample, score, iptm in [(0, 0.1, 0.1), (1, 0.9, 0.7)]:
        put(pred / f"design_seed_42_summary_confidence_sample_{sample}.json", json.dumps({"ranking_score": score, "iptm": iptm, "ptm": 0.01}))
        put(pred / f"design_seed_42_sample_{sample}.cif", cif)
    if mapping:
        put(p / "03_protenix_input_json/design.chain_map.json", json.dumps({"Z": {"protenix_chain": "A", "sequence_length": 1,
            "residue_map": [{"original_residue": 45, "insertion_code": "", "protenix_residue": 1, "aa": "A"}]}}))
    return root


def screen_empty(p):
    require("numpy"); root = p / "empty"; root.mkdir(); output = p / "report"
    run(ANTIBODY / "screen_protenix_results.py", "--protenix-root", root, "--out-dir", output, cwd=p, code=2)
    assert (output / "protenix_screening_summary.csv").read_text() == "design,decision\n"
    assert "Analyzed designs: 0" in (output / "protenix_screening_report.md").read_text()


def screen_pass(p):
    require("numpy"); root = prediction(p); output = p / "report"
    run(ANTIBODY / "screen_protenix_results.py", "--protenix-root", root, "--out-dir", output, "--hotspots", "Z45", cwd=p)
    rows = list(csv.DictReader((output / "protenix_screening_summary.csv").open()))
    assert len(rows) == 1 and rows[0]["decision"] == "PASS"
    assert rows[0]["ranking_score"] == "0.900" and rows[0]["iptm"] == "0.700"
    assert rows[0]["hotspot_prob"] == "1.000" and rows[0]["hotspot_sequence_positions"] == "A1"
    assert rows[0]["confidence_json"].endswith("sample_1.json") and rows[0]["ptm"] == "0.010"
    assert "- PASS: 1" in (output / "protenix_screening_report.md").read_text()


def screen_mapping_failure(p):
    require("numpy"); root = prediction(p, mapping=False); output = p / "report"
    r = run(ANTIBODY / "screen_protenix_results.py", "--protenix-root", root, "--out-dir", output, "--hotspots", "Z45", cwd=p, code=3)
    rows = list(csv.DictReader((output / "protenix_screening_summary.csv").open()))
    assert len(rows) == 1 and rows[0]["decision"] == "FAIL_hotspot_mapping" and rows[0]["hotspot_mapping_error"] == "missing_chain_map"
    assert "all designs failed hotspot mapping" in r.stderr and (output / "protenix_screening_report.md").is_file()


def hmmer_checksum(p):
    tarball = put(p / "source.tar.gz", "deliberately not a tar archive")
    # Availability is a prerequisite; the missing checksum must prevent using
    # either build command. These guard executables fail if they are invoked.
    tools = p / "build-tools"
    for tool in ("make", "gcc"):
        put(tools / tool, "#!/bin/sh\necho 'unexpected build execution' >&2\nexit 97\n").chmod(0o755)
    r = run(ANTIBODY / "install_hmmer_for_protenix_msa.sh", p / "prefix", p / "build", cwd=p, code=2,
            env={"HMMER_TARBALL": str(tarball), "HMMER_SHA256": "", "PATH": str(tools) + os.pathsep + os.environ["PATH"]})
    assert "HMMER_SHA256 is required" in r.stderr and "gzip:" not in r.stderr
    assert (p / "build/hmmer-3.4.tar.gz").read_bytes() == tarball.read_bytes()
    assert not (p / "build/hmmer-3.4").exists()


def hmmer_existing(p):
    prefix = p / "hmmer"; marker = p / "preflight/hmmer.ok"
    names = ["jackhmmer", "nhmmer", "hmmsearch", "hmmbuild", "hmmalign", "hmmscan"]
    for name in names: put(prefix / "bin" / name, "#!/bin/sh\nexit 97\n").chmod(0o755)
    before = {n: (prefix / "bin" / n).read_bytes() for n in names}
    r = run(ANTIBODY / "install_hmmer_for_protenix_msa.sh", prefix, p / "build", cwd=p,
            env={"HMMER_MARKER": str(marker)})
    assert "already available" in r.stdout and not (p / "build").exists()
    for name in names:
        assert f"{name}={prefix}/bin/{name}" in marker.read_text()
        assert (prefix / "bin" / name).read_bytes() == before[name]


def refuse_host_env(p):
    managed = p / "scientific-envs/revisions/test/rev/bin/python3"; managed.parent.mkdir(parents=True); managed.symlink_to(sys.executable)
    effect = p / "host-env-was-sourced"; host = put(p / "env.sh", f"touch '{effect}'\n")
    r = run(ANTIBODY / "install_pipeline_deps.sh", "--pipeline-home", p / "pipeline", "--python", managed,
            "--pipeline-env", host, cwd=p, code=2, env={"ANTIBODY_REQUIRE_SCIENCEDISCOVERY_ENV": "1"})
    assert "refusing --pipeline-env" in r.stderr and not effect.exists()


def managed_interpreter(p):
    executable = p / "scientific-envs/revisions/selected/revision/bin/python3"
    executable.parent.mkdir(parents=True); executable.symlink_to(sys.executable)
    return executable


def pipeline_partial(p, *, after):
    executable = managed_interpreter(p); root = p / "run"; rf = root / "01_rfdiffusion"
    put(rf / "output_000000.pdb", atom(1))
    if after:
        put(rf / "output_000001.pdb", atom(2))
        protected = put(root / "02_proteinmpnn/one_dldesign_0.pdb", atom(3))
    else:
        protected = rf / "output_000000.pdb"
    before = protected.read_bytes()
    put(p / "target.pdb", atom(1))
    common = ["--run-dir", root, "--num-designs", 2, "--app-dir", p / "apps", "--scripts-dir", ANTIBODY,
              "--python", executable, "--target-pdb", p / "target.pdb", "--protenix-dir", p / "protenix",
              "--protenix-ckpt", p / "weights.ckpt", "--hotspots", "[A1]"]
    if after: common += ["--rf-dir", rf]
    else: common += ["--framework-pdb", p / "framework.pdb", "--ckpt", p / "rf.ckpt"]
    r = run(ANTIBODY / ("run_after_rfdiffusion.sh" if after else "run_full_antibody_pipeline.sh"), *common,
            cwd=p, code=1, env={"ANTIBODY_REQUIRE_SCIENCEDISCOVERY_ENV": "1", "CANN_SET_ENV": ""})
    expected = "ProteinMPNN output has 1 PDB files, expected 2" if after else "RFdiffusion output has 1 PDB files, expected 2"
    assert expected in r.stderr and protected.read_bytes() == before
    assert not (root / "03_protenix_input_json").exists() and not (root / "04_protenix_output").exists()


def preflight_msa(p):
    executable = managed_interpreter(p); outputs = []
    for enabled in ("false", "true"):
        r = run(ANTIBODY / "check_real_pipeline_env.sh", "--app-dir", p / "apps", "--python", executable,
                "--protenix-use-msa", enabled, "--hmmer-home", p / "absent-hmmer", cwd=p, code=2,
                env={"ANTIBODY_REQUIRE_SCIENCEDISCOVERY_ENV": "1", "CANN_SET_ENV": ""})
        outputs.append(r.stdout + r.stderr)
    assert "[FAIL] hmmscan not found, but Protenix MSA is enabled." not in outputs[0]
    assert "Protenix MSA disabled; hmmscan is only needed" in outputs[0]
    assert "[FAIL] hmmscan not found, but Protenix MSA is enabled." in outputs[1]


def sandbox_environment(p):
    executable = os.environ.get("SCIENCE_ST_ANTIBODY_PYTHON", sys.executable); cfg, _ = manager_config(p)
    effect = p / "legacy-env-executed"
    legacy = put(p / "never-source.sh", f"touch '{effect}'\n")
    calls = p / "selected-python-calls.jsonl"
    observer = p / "observer"
    put(observer / "sitecustomize.py", f'''
import json, os, sys
keys = ['ANTIBODY_PIPELINE_HOME', 'ANTIBODY_PIPELINE_ENV', 'MINDSCIENCE_ROOT', 'HMMER_HOME', 'CANN_SET_ENV', 'SCIENCE_ENV_PYTHON', 'TMPDIR', 'MS_COMPILER_CACHE_PATH', 'ASCEND_WORK_PATH', 'HF_HOME']
with open({str(calls)!r}, 'a') as output:
    output.write(json.dumps({{'argv': sys.argv, 'runtime': sys.executable, 'env': {{key: os.environ.get(key) for key in keys}}}}) + '\\n')
''')
    r = run(ANTIBODY / "run_sandbox_pipeline.sh", "--validate-only", "--config", cfg, cwd=p, code=2,
            env={"SCIENCE_ENV_PYTHON": str(executable), "SCIENCEDISCOVERY_NPU_SCRATCH": str(p / "scratch"), "PYTHONPATH": str(observer),
                 "ANTIBODY_PIPELINE_ENV": str(legacy), "ANTIBODY_PIPELINE_HOME": "/absent/legacy-pipeline", "MINDSCIENCE_ROOT": "/absent/legacy", "HMMER_HOME": "/absent/legacy-hmmer"})
    assert (p / "scratch/tmp").is_dir() and (p / "scratch/mindspore-cache").is_dir()
    if "Managed environment validation failed" in r.stdout:
        raise Blocked("Actual sandbox dependency validation requires SCIENCE_ST_ANTIBODY_PYTHON with the pinned antibody requirements. Actual output: " + r.stdout[-3000:])
    # Deliberately absent model assets must be reported under the owned default
    # workspace, rather than discovered through the injected legacy host env.
    assert "Antibody pipeline validation" in r.stdout and "valid: False" in r.stdout
    assert f"mindscience_root: {p}/antibody_pipeline/models/mindscience" in r.stdout
    assert "/absent/legacy" not in r.stdout and str(legacy) not in r.stdout and not effect.exists()
    recorded = [json.loads(line) for line in calls.read_text().splitlines()]
    assert len(recorded) == 2
    assert [str(Path(value).resolve()) for value in recorded[0]['argv']] == [str(ANTIBODY / 'validate_managed_environment.py'), str(ANTIBODY.parent / 'requirements.txt')]
    assert recorded[1]['argv'] == [str(ANTIBODY / 'antibody_pipeline_manager.py'), 'validate', '--config', str(cfg)]
    for call in recorded:
        assert call['runtime'] == str(executable) and call['env']['SCIENCE_ENV_PYTHON'] == str(executable)
        assert all(call['env'][key] is None for key in ['ANTIBODY_PIPELINE_HOME', 'ANTIBODY_PIPELINE_ENV', 'MINDSCIENCE_ROOT', 'HMMER_HOME', 'CANN_SET_ENV'])
        assert all(call['env'][key].startswith(str(p / 'scratch') + '/') for key in ['TMPDIR', 'MS_COMPILER_CACHE_PATH', 'ASCEND_WORK_PATH', 'HF_HOME'])
    STEPS.append({'step':len(STEPS)+1, 'expected':'Both actual selected-runtime calls scrub legacy discovery and inherit owned scratch', 'actual':recorded})


def atom(serial, residue="ALA", chain="A", number=1, x=0, record="ATOM", alt=" ", insertion=" ", name="CA"):
    return f"{record:<6}{serial:5d} {name:^4}{alt}{residue:>3} {chain}{number:4d}{insertion}   {x:8.3f}{0:8.3f}{0:8.3f}  1.00 80.00           C\n"


def pocket_ligand(p):
    pdb = p / "protein.pdb"; output = p / "pocket.json"
    pdb.write_text(atom(1, x=1) + atom(2, x=2, name="CB") + atom(3, "GLY", number=2, x=4) + atom(4, "LEU", number=3, x=9)
                   + atom(5, "ATP", "B", 9, 0, "HETATM") + atom(6, "ATP", "B", 9, 0.5, "HETATM", name="P"))
    run(POCKET, pdb, "--ligand", "atp", "--cutoff", 5, "--output", output, cwd=p)
    got = json.loads(output.read_text())
    assert got["target"] == {"ligand": "ATP", "atoms": 2}
    assert [(x["chain"], x["number"], x["residue"], x["nearest_angstrom"]) for x in got["nearby_residues"]] == [("A", 1, "ALA", 0.5), ("A", 2, "GLY", 3.5)]
    assert got["input"] == str(pdb) and got["atoms"] == 6 and got["cutoff_angstrom"] == 5


def pocket_center(p):
    pdb = p / "models.pdb"; output = p / "center.json"
    pdb.write_text(atom(1, alt="B") + "ATOM  malformed\n" + atom(2, alt="A", x=2) + "ENDMDL\n" + atom(3, "GLY", number=99))
    run(POCKET, pdb, "--center", 0, 0, 0, "--output", output, cwd=p)
    got = json.loads(output.read_text())
    assert got["target"] == {"center": [0, 0, 0]}
    assert got["atoms"] == 1 and got["malformed_atom_records"] == 2
    assert [x["number"] for x in got["nearby_residues"]] == [1]


def pocket_cutoff(p):
    for cutoff in (0, 25.1):
        output = p / f"invalid-{cutoff}.json"
        r = run(POCKET, p / "does-not-exist.pdb", "--center", 0, 0, 0, "--cutoff", cutoff, "--output", output, cwd=p, code=2)
        assert "greater than 0 and at most 25" in r.stderr and "FileNotFoundError" not in r.stderr
        assert not output.exists()
    pdb = p / "valid.pdb"; pdb.write_text(atom(1, x=25))
    run(POCKET, pdb, "--center", 0, 0, 0, "--cutoff", 25, "--output", p / "valid.json", cwd=p)
    assert json.loads((p / "valid.json").read_text())["nearby_residues"][0]["nearest_angstrom"] == 25


def pocket_missing_ligand(p):
    pdb = p / "protein.pdb"; pdb.write_text(atom(1)); output = p / "missing.json"
    r = run(POCKET, pdb, "--ligand", "ZZZ", "--output", output, cwd=p, code=1)
    assert "Ligand residue ZZZ was not found" in r.stderr and not output.exists()


def conversion(p):
    inputs = p / "inputs"; inputs.mkdir(); output = p / "converted"
    for name in ("one_dldesign_0.pdb", "two_dldesign_0.pdb", "ignored.pdb"):
        (inputs / name).write_text(atom(1, "GLY", "Z", 7) + atom(2, "UNK", "Z", 8, insertion="A") + atom(3, "ALA", "C", 2))
    run(ANTIBODY / "pdb_to_protenix_json.py", inputs, "-o", output, cwd=p)
    assert sorted(x.name for x in output.iterdir()) == ["one_dldesign_0.chain_map.json", "one_dldesign_0.json", "two_dldesign_0.chain_map.json", "two_dldesign_0.json"]
    for stem in ("one_dldesign_0", "two_dldesign_0"):
        got = json.loads((output / (stem + ".json")).read_text())
        assert got == [{"name": stem, "sequences": [{"proteinChain": {"sequence": "GX", "count": 1, "id": ["A"]}}, {"proteinChain": {"sequence": "A", "count": 1, "id": ["B"]}}]}]
        mapping = json.loads((output / (stem + ".chain_map.json")).read_text())
        assert mapping["Z"]["protenix_chain"] == "A" and mapping["C"]["protenix_chain"] == "B"
        assert mapping["Z"]["residue_map"][1] == {"original_residue": 8, "insertion_code": "A", "protenix_residue": 2, "aa": "X"}


def multi_chain_conversion(p):
    pdb = p / "chains.pdb"; output = p / "converted"
    original_chains = "ABCDEFGHIJKLMNOPQRSTUVWXYZa"
    assert len(original_chains) == 27
    pdb.write_text("".join(atom(i + 1, "GLY", chain, 1, i) for i, chain in enumerate(original_chains)))
    run(ANTIBODY / "pdb_to_protenix_json.py", pdb, "-o", output, cwd=p)
    got = json.loads((output / "chains.json").read_text())
    mapping = json.loads((output / "chains.chain_map.json").read_text())
    expected_ids = [chr(ord("A") + i) for i in range(26)] + ["AA"]
    assert got[0]["name"] == "chains"
    json_ids = [entry["proteinChain"]["id"] for entry in got[0]["sequences"]]
    assert json_ids == [[chain_id] for chain_id in expected_ids]
    assert list(mapping) == list(original_chains)
    mapped_ids = [mapping[chain]["protenix_chain"] for chain in original_chains]
    assert mapped_ids == expected_ids
    assert all(entry["proteinChain"]["id"] == [mapping[chain]["protenix_chain"]]
               for entry, chain in zip(got[0]["sequences"], original_chains))
    assert len(set(mapped_ids)) == 27 and all(re.fullmatch(r"[A-Z]+", chain_id) for chain_id in mapped_ids)
    assert "[" not in mapped_ids


def empty_conversion(p):
    (p / "empty").mkdir(); output = p / "absent"
    r = run(ANTIBODY / "pdb_to_protenix_json.py", p / "empty", "-o", output, cwd=p, code=1)
    assert "no ProteinMPNN PDB files found" in r.stderr and not output.exists()


def compat(p):
    target = p / "inference.py"
    target.write_text("import random,json,sys\nprint(json.dumps({'value':random.randint(1.0,1.0),'argv':sys.argv}))\n")
    before = target.read_bytes()
    r = run(ANTIBODY / "protenix_py312_compat.py", target, "--seed", 42, cwd=p)
    assert json.loads(r.stdout) == {"value": 1, "argv": [str(target), "--seed", "42"]}
    assert target.read_bytes() == before


def missing_inference(p):
    r = run(ANTIBODY / "protenix_py312_compat.py", p / "missing-inference.py", cwd=p, code=2)
    assert "Protenix inference.py not found" in r.stderr


def requirement_syntax(p):
    req = p / "requirements.txt"; req.write_text("numpy>=1\n")
    r = run(ANTIBODY / "validate_managed_environment.py", req, cwd=p, code=2)
    assert f"unsupported requirement at {req}:1: numpy>=1" in r.stdout
    assert "use an unpinned package or an exact == version" in r.stdout and req.read_text() == "numpy>=1\n"


def missing_distribution(p):
    req = p / "requirements.txt"; req.write_text("sciencediscovery-does-not-exist-812f6f28\n")
    r = run(ANTIBODY / "validate_managed_environment.py", req, cwd=p, code=2)
    assert "missing distribution sciencediscovery-does-not-exist-812f6f28" in r.stdout
    assert "Managed environment validation failed" in r.stdout and "MANAGED_ENV_OK" not in r.stdout


def engineer_inspect(p):
    require("duckdb", "openpyxl", "pandas")
    a = put(p / "one/data.csv", "value,label\n1,first\n2,second\n")
    b = put(p / "two/data.csv", "value,label\n9,other\n")
    output = p / "schema.json"; env = {"TMPDIR": str(p), "HOME": str(p)}
    r = run(ENGINEER, "--action", "inspect", "--files", a, b, "--output-file", output, cwd=p, env=env)
    before = output.read_bytes(); got = json.loads(before)
    assert len(got) == 2 and len({x["sql_table_name"] for x in got.values()}) == 2
    assert sorted(x["row_count"] for x in got.values()) == [1, 2]
    assert {row["value"] for value in got.values() for row in value["sample_rows"]} == {1, 2, 9}
    r = run(ENGINEER, "--action", "inspect", "--files", a, b, "--output-file", output, cwd=p, env=env)
    assert "Cache hit!" in r.stderr + r.stdout and output.read_bytes() == before


def engineer_export(p):
    require("duckdb", "openpyxl")
    script = put(p / "analysis.py", "result = [{'name':'alpha','value':3},{'name':'beta','value':5}]\n")
    output = p / "results.csv"
    run(ENGINEER, "--action", "run", "--language", "python", "--code-file", script, "--output-file", output, cwd=p)
    assert list(csv.DictReader(output.open())) == [{"name": "alpha", "value": "3"}, {"name": "beta", "value": "5"}]


def engineer_child_failure(p):
    require("duckdb", "openpyxl")
    script = put(p / "failure.py", "import sys\nprint('owned child failure',file=sys.stderr)\nraise SystemExit(7)\n")
    output = p / "failure.json"
    run(ENGINEER, "--action", "run", "--language", "python", "--code-file", script, "--output-file", output, cwd=p, code=7)
    got = json.loads(output.read_text())
    assert got["exit_code"] == 7 and "owned child failure" in got["stdout_stderr"]


def engineer_missing_r(p):
    require("duckdb", "openpyxl")
    empty_path = p / "empty-bin"; empty_path.mkdir(); output = p / "no-result.csv"
    r = run(ENGINEER, "--action", "run", "--language", "r", "--code", "result <- 1", "--output-file", output,
            cwd=p, env={"PATH": str(empty_path)}, code=1)
    assert "R is not installed or not found" in r.stderr and not output.exists()


CASES = {"R2-PY-001": pocket_ligand, "R2-PY-002": pocket_center, "R2-PY-003": pocket_cutoff,
         "R2-PY-004": pocket_missing_ligand, "R2-PY-005": conversion, "R2-PY-006": empty_conversion,
         "R2-PY-030": multi_chain_conversion,
         "R2-PY-007": compat, "R2-PY-008": missing_inference, "R2-PY-009": requirement_syntax,
         "R2-PY-010": missing_distribution, "R2-PY-011": engineer_inspect, "R2-PY-012": engineer_export,
         "R2-PY-013": engineer_child_failure, "R2-PY-014": engineer_missing_r,
         "R2-PY-015": manager_init, "R2-PY-016": manager_escape, "R2-PY-017": manager_incomplete,
         "R2-PY-018": manager_complete, "R2-PY-019": manager_manifest,
         "R2-PY-022": screen_empty, "R2-PY-023": screen_pass, "R2-PY-024": screen_mapping_failure,
         "R2-PY-020": lambda p: pipeline_partial(p, after=True), "R2-PY-021": lambda p: pipeline_partial(p, after=False),
         "R2-PY-025": sandbox_environment,
         "R2-PY-026": hmmer_checksum, "R2-PY-027": hmmer_existing, "R2-PY-028": refuse_host_env,
         "R2-PY-029": preflight_msa}


def main():
    parser = argparse.ArgumentParser(description=__doc__); parser.add_argument("--case", required=True, choices=CASES)
    args = parser.parse_args(); status = "FAIL"; error = None; code = 1
    try:
        with tempfile.TemporaryDirectory(prefix="science-cli-") as directory:
            CASES[args.case](Path(directory).resolve())
        status, code = "PASS", 0
    except Blocked as exc:
        status, error, code = "BLOCKED", str(exc), 78
    except Exception:
        error = traceback.format_exc()
    print(json.dumps({"id": args.case, "status": status, "steps": STEPS, "error": error}, ensure_ascii=False))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
