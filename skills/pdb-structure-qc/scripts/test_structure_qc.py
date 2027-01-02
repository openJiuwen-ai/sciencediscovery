"""Self-contained checks for structure_qc.py (run: python3 test_structure_qc.py)."""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "structure_qc.py"


def atom(record, serial, name, resname, chain, resseq, xyz, element="C"):
    return (
        f"{record:<6}{serial:5d}  {name.strip():<3} {resname:>3} {chain}{resseq:4d}    "
        f"{xyz[0]:8.3f}{xyz[1]:8.3f}{xyz[2]:8.3f}  1.00  0.00           {element:>2}  "
    )


def backbone(serial, resname, chain, resseq, x):
    lines = []
    for offset, name in enumerate(("N", "CA", "C", "O")):
        lines.append(atom("ATOM", serial + offset, name, resname, chain, resseq, (x + 1.5 * offset, 0.0, 0.0), "N" if name == "N" else "C"))
    return lines


class StructureQcTest(unittest.TestCase):
 def test_reports_nonstandard_gaps_missing_backbone_and_ligands(self):
        lines = backbone(1, "MSE", "A", 1, 0.0)          # parent MET, no gap
        lines += backbone(5, "ALA", "A", 2, 6.0)         # 4 Å step: C(i)-N(i+1) = 4 Å > cutoff, so not a clash
        lines += backbone(9, "GLY", "A", 5, 12.0)         # gap 3-4 missing by numbering; N-CA distance within residue is fine
        lines = [l for l in lines if not (" GLY A   5" in l and " CA " in l)]  # CA missing on GLY 5
        lines.append(atom("HETATM", 20, "P", "ATP", "B", 300, (20.0, 0.0, 0.0), "P"))
        lines.append(atom("HETATM", 21, "P", "DA", "C", 1, (30.0, 0.0, 0.0), "P"))
        lines.append(atom("HETATM", 22, "O", "HOH", "D", 1, (40.0, 0.0, 0.0), "O"))
        with tempfile.TemporaryDirectory() as tmp:
            pdb = Path(tmp) / "probe.pdb"
            out = Path(tmp) / "out"
            pdb.write_text("\n".join(lines) + "\nEND\n", encoding="utf-8")
            run = subprocess.run([sys.executable, str(SCRIPT), str(pdb), "--out-dir", str(out)], capture_output=True, text=True)
            self.assertEqual(run.returncode, 0, run.stderr)
            result = json.loads((out / "probe.qc.json").read_text(encoding="utf-8"))
            chain_a = next(c for c in result["chains"] if c["chain"] == "A")
            self.assertEqual(chain_a["sequence"], "MAG")
            self.assertEqual(chain_a["nonstandard_residues"], [{"resname": "MSE", "parent": "MET", "count": 1}])
            self.assertEqual(chain_a["missing_residues_total"], 2)
            self.assertEqual(chain_a["residues_missing_backbone"], [{"residue": "5", "resname": "GLY", "missing": ["CA"]}])
            self.assertEqual(result["clashes"]["count"], 0)
            self.assertEqual({h["resname"]: h["class"] for h in result["hetero_groups"]}, {"ATP": "ligand", "DA": "nucleic"})
            self.assertEqual(result["water_molecules"], 1)
            self.assertTrue((out / "probe.qc.chains.csv").is_file() and (out / "probe.qc.md").is_file())

 def test_detects_clash_and_threshold_exit(self):
        lines = backbone(1, "ALA", "A", 1, 0.0) + backbone(5, "LEU", "B", 1, 1.2)  # chains overlap: < 2 Å
        with tempfile.TemporaryDirectory() as tmp:
            pdb = Path(tmp) / "clash.pdb"
            pdb.write_text("\n".join(lines) + "\n", encoding="utf-8")
            run = subprocess.run([sys.executable, str(SCRIPT), str(pdb), "--out-dir", tmp, "--max-clashes", "0"], capture_output=True, text=True)
            self.assertEqual(run.returncode, 3)
            result = json.loads((Path(tmp) / "clash.qc.json").read_text(encoding="utf-8"))
            self.assertGreater(result["clashes"]["count"], 0)

 def test_rejects_missing_file(self):
        run = subprocess.run([sys.executable, str(SCRIPT), "/nonexistent.pdb", "--out-dir", "/tmp"], capture_output=True, text=True)
        self.assertEqual(run.returncode, 2)


 def test_unknown_atom_residue_is_kept_as_x_and_reported(self):
        lines = backbone(1, "ALA", "A", 1, 0.0) + backbone(5, "ZZZ", "A", 2, 8.0)
        with tempfile.TemporaryDirectory() as tmp:
            pdb = Path(tmp) / "unk.pdb"
            pdb.write_text("\n".join(lines) + "\n", encoding="utf-8")
            run = subprocess.run([sys.executable, str(SCRIPT), str(pdb), "--out-dir", tmp], capture_output=True, text=True)
            self.assertEqual(run.returncode, 0, run.stderr)
            c = json.loads((Path(tmp) / "unk.qc.json").read_text(encoding="utf-8"))["chains"][0]
            self.assertEqual(c["sequence"], "AX")
            self.assertEqual(c["residue_range"], [1, 2])
            self.assertEqual(c["unknown_residues"], [{"resname": "ZZZ", "count": 1, "positions": ["2"]}])

 def test_ligand_between_polymer_residues_does_not_break_peptide_exclusion(self):
        lines = backbone(1, "ALA", "A", 1, 0.0)          # C at x = 3.0
        lines = [l for l in lines if "  O   ALA A   1" not in l]  # drop O so only the peptide C-N pair is close
        lines += [atom("HETATM", 20, "C1", "LIG", "B", 1, (50.0, 0.0, 0.0), "C")]
        lines += backbone(5, "ALA", "A", 2, 4.4)          # N at x = 4.4 -> C-N = 1.4 Å peptide bond
        with tempfile.TemporaryDirectory() as tmp:
            pdb = Path(tmp) / "pep.pdb"
            pdb.write_text("\n".join(lines) + "\n", encoding="utf-8")
            run = subprocess.run([sys.executable, str(SCRIPT), str(pdb), "--out-dir", tmp], capture_output=True, text=True)
            self.assertEqual(run.returncode, 0, run.stderr)
            result = json.loads((Path(tmp) / "pep.qc.json").read_text(encoding="utf-8"))
            self.assertEqual(result["clashes"]["count"], 0)

 def test_nan_coordinate_is_malformed_and_does_not_crash(self):
        lines = backbone(1, "ALA", "A", 1, 0.0)
        lines.append(atom("ATOM", 9, "CB", "ALA", "A", 1, (float("nan"), 0.0, 0.0), "C"))
        with tempfile.TemporaryDirectory() as tmp:
            pdb = Path(tmp) / "nan.pdb"
            pdb.write_text("\n".join(lines) + "\n", encoding="utf-8")
            run = subprocess.run([sys.executable, str(SCRIPT), str(pdb), "--out-dir", tmp], capture_output=True, text=True)
            self.assertEqual(run.returncode, 0, run.stderr)
            result = json.loads((Path(tmp) / "nan.qc.json").read_text(encoding="utf-8"))
            self.assertEqual(result["malformed_atom_records"], 1)

 def test_non_polymer_chain_has_residue_range_and_leading_digit_hydrogen_ignored(self):
        lines = [atom("HETATM", 1, "C1", "LIG", "L", 10, (0.0, 0.0, 0.0), "C"),
                 atom("HETATM", 2, "C2", "LIG", "L", 12, (3.0, 0.0, 0.0), "C")]
        # 1H atom without element column placed 1.0 Å from C1 must not count as a heavy-atom clash
        lines.append(atom("HETATM", 3, "1H", "LIG", "L", 10, (1.0, 0.0, 0.0), ""))
        with tempfile.TemporaryDirectory() as tmp:
            pdb = Path(tmp) / "lig.pdb"
            pdb.write_text("\n".join(lines) + "\n", encoding="utf-8")
            run = subprocess.run([sys.executable, str(SCRIPT), str(pdb), "--out-dir", tmp], capture_output=True, text=True)
            self.assertEqual(run.returncode, 0, run.stderr)
            result = json.loads((Path(tmp) / "lig.qc.json").read_text(encoding="utf-8"))
            c = result["chains"][0]
            self.assertEqual(c["residue_range"], [10, 12])
            self.assertEqual(c["residue_count"], 2)
            self.assertEqual(result["clashes"]["count"], 0)


if __name__ == "__main__":
    unittest.main()
