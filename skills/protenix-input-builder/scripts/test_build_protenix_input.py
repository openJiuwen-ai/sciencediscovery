"""Self-contained checks for build_protenix_input.py (run: python3 test_build_protenix_input.py)."""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "build_protenix_input.py"


def atom(record, serial, name, resname, chain, resseq, xyz):
    return (f"{record:<6}{serial:5d}  {name.strip():<3} {resname:>3} {chain}{resseq:4d}    "
            f"{xyz[0]:8.3f}{xyz[1]:8.3f}{xyz[2]:8.3f}  1.00  0.00           C  ")


def residue(serial, resname, chain, resseq, x):
    return [atom("ATOM", serial + i, n, resname, chain, resseq, (x + 1.5 * i, 0.0, 0.0)) for i, n in enumerate(("N", "CA", "C", "O"))]


def build(tmp: Path, args):
    return subprocess.run([sys.executable, str(SCRIPT), *args, "--name", "job", "--out-dir", str(tmp)], capture_output=True, text=True)


class BuilderTest(unittest.TestCase):
    def test_merges_identical_chains_and_handles_mse_glycan_ion(self):
        with tempfile.TemporaryDirectory() as tmp:
            lines = []
            serial = 1
            for chain in ("A", "B"):  # identical chains -> count 2
                for i, name in enumerate(("MSE", "ALA", "GLY"), 1):
                    r = residue(serial, name, chain, i, 10.0 * i)
                    lines += r
                    serial += 4
            lines.append(atom("HETATM", 50, "C1", "NAG", "C", 1, (60, 0, 0)))
            lines.append(atom("HETATM", 51, "C1", "NAG", "C", 2, (62, 0, 0)))
            lines.append(atom("HETATM", 52, "C1", "BMA", "C", 3, (64, 0, 0)))
            lines.append(atom("HETATM", 60, "MG", "MG", "D", 1, (70, 0, 0)))
            lines.append(atom("HETATM", 61, "O", "HOH", "E", 1, (80, 0, 0)))
            pdb = Path(tmp) / "probe.pdb"
            pdb.write_text("\n".join(lines) + "\n", encoding="utf-8")
            run = build(Path(tmp) / "out", [str(pdb)])
            self.assertEqual(run.returncode, 0, run.stderr)
            job = json.loads((Path(tmp) / "out" / "job.json").read_text(encoding="utf-8"))[0]
            kinds = [next(iter(e)) for e in job["sequences"]]
            self.assertEqual(kinds, ["proteinChain", "ligand", "ion"])
            protein = job["sequences"][0]["proteinChain"]
            self.assertEqual(protein["sequence"], "MAG")
            self.assertEqual(protein["count"], 2)
            self.assertEqual(protein["id"], ["A", "B"])
            self.assertEqual(protein["modifications"], [{"ptmType": "CCD_MSE", "ptmPosition": 1}])
            self.assertEqual(job["sequences"][1]["ligand"]["ligand"], "CCD_NAG_NAG_BMA")
            self.assertEqual(job["sequences"][2]["ion"], {"ion": "MG", "count": 1})
            chain_map = json.loads((Path(tmp) / "out" / "job.chain_map.json").read_text(encoding="utf-8"))
            self.assertEqual(chain_map["chains"]["C"]["kind"], "glycan")
            self.assertNotIn("covalent_bonds", job)

    def test_error_mode_stops_on_unknown_residue(self):
        with tempfile.TemporaryDirectory() as tmp:
            lines = residue(1, "ALA", "A", 1, 0.0) + residue(5, "ZZZ", "A", 2, 6.0)
            pdb = Path(tmp) / "u.pdb"
            pdb.write_text("\n".join(lines) + "\n", encoding="utf-8")
            run = build(Path(tmp) / "o1", [str(pdb)])
            self.assertEqual(run.returncode, 2)
            run = build(Path(tmp) / "o2", [str(pdb), "--nonstandard", "X"])
            self.assertEqual(run.returncode, 0, run.stderr)
            job = json.loads((Path(tmp) / "o2" / "job.json").read_text(encoding="utf-8"))[0]
            self.assertEqual(job["sequences"][0]["proteinChain"]["sequence"], "AX")

    def test_fasta_input_and_msa(self):
        with tempfile.TemporaryDirectory() as tmp:
            fa = Path(tmp) / "in.fasta"
            fa.write_text(">H|heavy\nMKTAYIAK\n>A|dna\nACGTACGT\n", encoding="utf-8")
            msa = Path(tmp) / "msa"
            msa.mkdir()
            (msa / "H.a3m").write_text(">x\nMKTAYIAK\n", encoding="utf-8")
            run = build(Path(tmp) / "out", [str(fa), "--msa-dir", str(msa)])
            self.assertEqual(run.returncode, 0, run.stderr)
            job = json.loads((Path(tmp) / "out" / "job.json").read_text(encoding="utf-8"))[0]
            self.assertEqual([next(iter(e)) for e in job["sequences"]], ["proteinChain", "dnaSequence"])
            self.assertTrue(job["sequences"][0]["proteinChain"]["unpairedMsaPath"].endswith("H.a3m"))


    def test_all_unknown_atom_chain_respects_nonstandard_policy(self):
        with tempfile.TemporaryDirectory() as tmp:
            pdb = Path(tmp) / "unk.pdb"
            pdb.write_text("\n".join(residue(1, "ZZZ", "A", 1, 0.0)) + "\n", encoding="utf-8")
            run = build(Path(tmp) / "e", [str(pdb), "--nonstandard", "error"])
            self.assertEqual(run.returncode, 2)
            run = build(Path(tmp) / "x", [str(pdb), "--nonstandard", "X"])
            self.assertEqual(run.returncode, 0, run.stderr)
            job = json.loads((Path(tmp) / "x" / "job.json").read_text(encoding="utf-8"))[0]
            self.assertEqual(list(job["sequences"][0]), ["proteinChain"])
            self.assertEqual(job["sequences"][0]["proteinChain"]["sequence"], "X")

    def test_ion_on_protein_chain_is_an_ion_and_kept_without_ligands(self):
        with tempfile.TemporaryDirectory() as tmp:
            lines = residue(1, "ALA", "A", 1, 0.0) + [atom("HETATM", 20, "MG", "MG", "A", 100, (9, 9, 9))]
            pdb = Path(tmp) / "ion.pdb"
            pdb.write_text("\n".join(lines) + "\n", encoding="utf-8")
            run = build(Path(tmp) / "out", [str(pdb), "--ligands"])
            self.assertEqual(run.returncode, 0, run.stderr)
            job = json.loads((Path(tmp) / "out" / "job.json").read_text(encoding="utf-8"))[0]
            self.assertEqual([next(iter(e)) for e in job["sequences"]], ["proteinChain", "ion"])
            self.assertEqual(job["sequences"][1]["ion"], {"ion": "MG", "count": 1})

    def test_ion_counts_add_across_files_and_ids_are_unique(self):
        with tempfile.TemporaryDirectory() as tmp:
            p1, p2 = Path(tmp) / "p1.pdb", Path(tmp) / "p2.pdb"
            lines1 = residue(1, "ALA", "A", 1, 0.0) + [atom("HETATM", 10, "MG", "MG", "I", 1, (5, 0, 0)), atom("HETATM", 11, "MG", "MG", "I", 2, (7, 0, 0))]
            lines2 = residue(1, "GLY", "A", 1, 0.0) + [atom("HETATM", 10, "MG", "MG", "I", 1, (5, 0, 0)), atom("HETATM", 11, "MG", "MG", "I", 2, (7, 0, 0))]
            p1.write_text("\n".join(lines1) + "\n", encoding="utf-8")
            p2.write_text("\n".join(lines2) + "\n", encoding="utf-8")
            run = build(Path(tmp) / "out", [str(p1), str(p2)])
            self.assertEqual(run.returncode, 0, run.stderr)
            job = json.loads((Path(tmp) / "out" / "job.json").read_text(encoding="utf-8"))[0]
            self.assertEqual(sorted(next(iter(e)) for e in job["sequences"]), ["ion", "proteinChain", "proteinChain"])
            ions = [e["ion"] for e in job["sequences"] if "ion" in e]
            self.assertEqual(ions, [{"ion": "MG", "count": 4}])
            ids = [e["proteinChain"]["id"][0] for e in job["sequences"] if "proteinChain" in e]
            self.assertEqual(len(set(ids)), 2)  # duplicate source chain id is renamed
            cm = json.loads((Path(tmp) / "out" / "job.chain_map.json").read_text(encoding="utf-8"))
            self.assertEqual(len(cm["ions"]), 1)
            self.assertEqual(cm["ions"][0]["count"], 4)

    def test_nonstandard_error_rejects_mse(self):
        with tempfile.TemporaryDirectory() as tmp:
            pdb = Path(tmp) / "mse.pdb"
            pdb.write_text("\n".join(residue(1, "MSE", "A", 1, 0.0)) + "\n", encoding="utf-8")
            run = build(Path(tmp) / "out", [str(pdb), "--nonstandard", "error"])
            self.assertEqual(run.returncode, 2)


if __name__ == "__main__":
    unittest.main()
