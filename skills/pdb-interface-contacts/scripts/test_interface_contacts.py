"""Self-contained checks for interface_contacts.py (run: python3 test_interface_contacts.py)."""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "interface_contacts.py"


def atom(record, serial, name, resname, chain, resseq, xyz, element="C"):
    return (f"{record:<6}{serial:5d}  {name.strip():<3} {resname:>3} {chain}{resseq:4d}    "
            f"{xyz[0]:8.3f}{xyz[1]:8.3f}{xyz[2]:8.3f}  1.00  0.00           {element:>2}  ")


class InterfaceTest(unittest.TestCase):
    def test_reports_contacts_hbond_and_salt_bridge(self):
        lines = [atom("ATOM", 1, "CA", "LYS", "A", 1, (0, 0, 0)),
                 atom("ATOM", 2, "NZ", "LYS", "A", 1, (3.0, 0, 0), "N"),
                 atom("ATOM", 3, "CA", "ASP", "B", 1, (7.0, 0, 0)),
                 atom("ATOM", 4, "OD1", "ASP", "B", 1, (5.0, 0, 0), "O"),
                 atom("ATOM", 5, "CA", "LEU", "C", 1, (40, 0, 0))]
        with tempfile.TemporaryDirectory() as tmp:
            pdb = Path(tmp) / "p.pdb"
            pdb.write_text("\n".join(lines) + "\n", encoding="utf-8")
            run = subprocess.run([sys.executable, str(SCRIPT), str(pdb), "--out-dir", tmp, "--chain-a", "A", "--chain-b", "B"], capture_output=True, text=True)
            self.assertEqual(run.returncode, 0, run.stderr)
            report = json.loads((Path(tmp) / "p.interfaces.json").read_text(encoding="utf-8"))
            pair = report["pairs"][0]
            self.assertEqual(pair["heavy_contact_pairs"], 1)
            self.assertEqual(pair["hydrogen_bond_contacts"], 1)
            self.assertEqual(pair["salt_bridge_contacts"], 1)
            self.assertEqual(pair["interface_residues_a"], ["1"])
            self.assertEqual(pair["ca_epitope_a"], ["1"])

    def test_unknown_chain_exits_2(self):
        with tempfile.TemporaryDirectory() as tmp:
            pdb = Path(tmp) / "p.pdb"
            pdb.write_text(atom("ATOM", 1, "CA", "ALA", "A", 1, (0, 0, 0)), encoding="utf-8")
            run = subprocess.run([sys.executable, str(SCRIPT), str(pdb), "--out-dir", tmp, "--chain-a", "A", "--chain-b", "Z"], capture_output=True, text=True)
            self.assertEqual(run.returncode, 2)


    def test_same_chain_pair_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            pdb = Path(tmp) / "p.pdb"
            pdb.write_text(atom("ATOM", 1, "CA", "LYS", "A", 1, (0, 0, 0)) + "\n", encoding="utf-8")
            run = subprocess.run([sys.executable, str(SCRIPT), str(pdb), "--out-dir", tmp, "--chain-a", "A", "--chain-b", "A"], capture_output=True, text=True)
            self.assertEqual(run.returncode, 2)

    def test_salt_bridge_requires_charged_residues(self):
        lines = [atom("HETATM", 1, "NZ", "LIG", "A", 1, (0, 0, 0), "N"),
                 atom("HETATM", 2, "OD1", "LIG", "B", 1, (3.0, 0, 0), "O")]
        with tempfile.TemporaryDirectory() as tmp:
            pdb = Path(tmp) / "p.pdb"
            pdb.write_text("\n".join(lines) + "\n", encoding="utf-8")
            run = subprocess.run([sys.executable, str(SCRIPT), str(pdb), "--out-dir", tmp], capture_output=True, text=True)
            self.assertEqual(run.returncode, 0, run.stderr)
            pair = json.loads((Path(tmp) / "p.interfaces.json").read_text(encoding="utf-8"))["pairs"][0]
            self.assertEqual(pair["salt_bridge_contacts"], 0)

    def test_empty_pdb_exits_2(self):
        with tempfile.TemporaryDirectory() as tmp:
            pdb = Path(tmp) / "empty.pdb"
            pdb.write_text("HEADER    EMPTY\nEND\n", encoding="utf-8")
            run = subprocess.run([sys.executable, str(SCRIPT), str(pdb), "--out-dir", tmp], capture_output=True, text=True)
            self.assertEqual(run.returncode, 2)


if __name__ == "__main__":
    unittest.main()
