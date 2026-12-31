#!/usr/bin/env python3
"""Residue-level interface contacts between chains in a local PDB file.

Standard library only. For every pair of polymer / ligand chains (or the pair
the user names) it lists residue pairs with a heavy-atom contact, the CA-8 Å
epitope on each side, candidate hydrogen bonds (N/O pairs within 3.5 A),
salt bridges (charged groups within 4.0 A) and the hydrophobic fraction of
interface residues. Writes JSON and a residue-pair CSV. Geometric proximity is
an observation, not evidence of binding energy.
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import sys
from collections import defaultdict
from pathlib import Path

AA3 = {"ALA", "ARG", "ASN", "ASP", "CYS", "GLN", "GLU", "GLY", "HIS", "ILE", "LEU", "LYS", "MET", "PHE", "PRO", "SER", "THR", "TRP", "TYR", "VAL"}
HYDROPHOBIC = {"ALA", "VAL", "ILE", "LEU", "MET", "PHE", "TRP", "TYR", "PRO"}
POLAR = {"N", "O", "NE", "NH1", "NH2", "ND1", "ND2", "NZ", "OG", "OG1", "OH", "OE1", "OE2", "OD1", "OD2", "SG"}
NEGATIVE = {"OD1", "OD2", "OE1", "OE2"}
POSITIVE = {"NZ", "NH1", "NH2", "NE"}
WATER = {"HOH", "WAT", "DOD"}
NEGATIVE_RES = {"ASP", "GLU"}
POSITIVE_RES = {"LYS", "ARG"}


def guess_element(raw: str) -> str:
    name = raw.strip()
    if not name:
        return ""
    if raw[0].isdigit():
        return name[1:2].upper()
    if not raw[0].isspace():
        return name[:2].upper()
    return name[0].upper()


def parse(path: Path):
    residues = {}
    order = []
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        if line.startswith("ENDMDL"):
            break
        if not line.startswith(("ATOM  ", "HETATM")) or len(line) < 54:
            continue
        try:
            altloc = line[16].strip()
            if altloc and altloc != "A":
                continue
            resname = line[17:20].strip().upper()
            if resname in WATER:
                continue
            key = (line[21].strip() or "_", int(line[22:26]), line[26].strip(), resname)
            name = line[12:16].strip()
            if not name:
                continue
            xyz = (float(line[30:38]), float(line[38:46]), float(line[46:54]))
            if not all(math.isfinite(v) for v in xyz):
                continue
            atom = {"name": name, "element": (line[76:78].strip().upper() or guess_element(line[12:16])),
                    "xyz": xyz}
        except ValueError:
            continue
        if key not in residues:
            residues[key] = {"chain": key[0], "resseq": key[1], "icode": key[2], "resname": resname, "record": line[:6].strip(), "atoms": []}
            order.append(key)
        residues[key]["atoms"].append(atom)
    return [residues[k] for k in order]


def dist(a, b):
    return math.dist(a["xyz"], b["xyz"])


def analyse_pair(side_a, side_b, heavy_cutoff, ca_cutoff, hbond_cutoff, salt_cutoff):
    contacts = defaultdict(lambda: {"min_heavy": math.inf, "hbonds": 0, "salt_bridges": 0, "ca": False})
    for ia, ra in enumerate(side_a):
        for ib, rb in enumerate(side_b):
            best = math.inf
            for a in ra["atoms"]:
                if a["element"] in {"H", "D"}:
                    continue
                for b in rb["atoms"]:
                    if b["element"] in {"H", "D"}:
                        continue
                    d = dist(a, b)
                    best = min(best, d)
                    entry = contacts[(ia, ib)]
                    if d <= heavy_cutoff:
                        entry["min_heavy"] = min(entry["min_heavy"], d)
                        if d <= hbond_cutoff and a["name"] in POLAR and b["name"] in POLAR:
                            entry["hbonds"] += 1
                        charged_pair = (
                            (ra["resname"] in NEGATIVE_RES and a["name"] in NEGATIVE and rb["resname"] in POSITIVE_RES and b["name"] in POSITIVE)
                            or (ra["resname"] in POSITIVE_RES and a["name"] in POSITIVE and rb["resname"] in NEGATIVE_RES and b["name"] in NEGATIVE)
                        )
                        if d <= salt_cutoff and charged_pair:
                            entry["salt_bridges"] += 1
            if best <= ca_cutoff and ra["resname"] in AA3 and rb["resname"] in AA3:
                ca_a = next((a for a in ra["atoms"] if a["name"] == "CA"), None)
                ca_b = next((a for a in rb["atoms"] if a["name"] == "CA"), None)
                if ca_a and ca_b and dist(ca_a, ca_b) <= ca_cutoff:
                    contacts[(ia, ib)]["ca"] = True
    for (ia, ib), value in contacts.items():
        value["a"], value["b"] = side_a[ia], side_b[ib]
    return contacts


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("pdb", type=Path)
    parser.add_argument("--chain-a")
    parser.add_argument("--chain-b")
    parser.add_argument("--heavy-cutoff", type=float, default=4.0)
    parser.add_argument("--ca-cutoff", type=float, default=8.0)
    parser.add_argument("--hbond-cutoff", type=float, default=3.5)
    parser.add_argument("--salt-cutoff", type=float, default=4.0)
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--stem", default=None)
    args = parser.parse_args()
    if (args.chain_a is None) != (args.chain_b is None):
        parser.error("give both --chain-a and --chain-b, or neither for all chain pairs")
    if args.chain_a is not None and args.chain_a == args.chain_b:
        parser.error("--chain-a and --chain-b must name two different chains")
    for opt in ("heavy_cutoff", "ca_cutoff", "hbond_cutoff", "salt_cutoff"):
        value = getattr(args, opt)
        if not math.isfinite(value) or value <= 0:
            parser.error(f"--{opt.replace('_', '-')} must be a positive distance")
    if not args.pdb.is_file():
        print(f"error: PDB file not found: {args.pdb}", file=sys.stderr)
        return 2
    residues = parse(args.pdb)
    if not residues:
        print(f"error: no ATOM/HETATM records with valid coordinates in {args.pdb}", file=sys.stderr)
        return 2
    by_chain = defaultdict(list)
    for r in residues:
        by_chain[r["chain"]].append(r)
    chains = sorted(by_chain)
    if args.chain_a is not None:
        pairs = [(args.chain_a, args.chain_b)]
        for c in pairs[0]:
            if c not in by_chain:
                print(f"error: chain {c} not found; chains present: {', '.join(chains)}", file=sys.stderr)
                return 2
    else:
        pairs = [(a, b) for i, a in enumerate(chains) for b in chains[i + 1:]]
    stem = args.stem or args.pdb.stem
    args.out_dir.mkdir(parents=True, exist_ok=True)
    report = {"input": str(args.pdb), "cutoffs": {"heavy": args.heavy_cutoff, "ca": args.ca_cutoff, "hbond": args.hbond_cutoff, "salt_bridge": args.salt_cutoff}, "pairs": []}
    rows = []
    for a, b in pairs:
        contacts = analyse_pair(by_chain[a], by_chain[b], args.heavy_cutoff, args.ca_cutoff, args.hbond_cutoff, args.salt_cutoff)
        heavy = {k: v for k, v in contacts.items() if v["min_heavy"] <= args.heavy_cutoff}
        ca = {k: v for k, v in contacts.items() if v["ca"]}
        res_a = sorted({(v["a"]["resseq"], v["a"]["icode"]): v["a"] for v in heavy.values()}.values(), key=lambda r: (r["resseq"], r["icode"]))
        res_b = sorted({(v["b"]["resseq"], v["b"]["icode"]): v["b"] for v in heavy.values()}.values(), key=lambda r: (r["resseq"], r["icode"]))
        hyd_a = [r for r in res_a if r["resname"] in HYDROPHOBIC]
        hyd_b = [r for r in res_b if r["resname"] in HYDROPHOBIC]
        entry = {
            "chain_a": a, "chain_b": b,
            "heavy_contact_pairs": len(heavy), "ca_contact_pairs": len(ca),
            "interface_residues_a": [f"{r['resseq']}{r['icode']}" for r in res_a],
            "interface_residues_b": [f"{r['resseq']}{r['icode']}" for r in res_b],
            "ca_epitope_a": sorted({f"{v['a']['resseq']}{v['a']['icode']}" for v in ca.values()}),
            "ca_epitope_b": sorted({f"{v['b']['resseq']}{v['b']['icode']}" for v in ca.values()}),
            "hydrophobic_fraction_a": round(len(hyd_a) / len(res_a), 3) if res_a else None,
            "hydrophobic_fraction_b": round(len(hyd_b) / len(res_b), 3) if res_b else None,
            "hydrogen_bond_contacts": sum(v["hbonds"] for v in heavy.values()),
            "salt_bridge_contacts": sum(v["salt_bridges"] for v in heavy.values()),
        }
        report["pairs"].append(entry)
        for v in sorted(heavy.values(), key=lambda item: item["min_heavy"]):
            ra, rb = v["a"], v["b"]
            rows.append([a, f"{ra['resseq']}{ra['icode']}", ra["resname"], b, f"{rb['resseq']}{rb['icode']}", rb["resname"], round(v["min_heavy"], 2), v["hbonds"], v["salt_bridges"], int(v["ca"])])
    report["limitations"] = ["Heavy-atom contacts within the cutoff are geometric neighbours, not bonds.", "Hydrogen bonds are polar atom pairs (N/O, plus cysteine SG) within the cutoff; donor/acceptor geometry and protonation are not checked.", "Salt bridges pair ASP/GLU carboxylate oxygens with LYS/ARG nitrogens; HIS is excluded."]
    (args.out_dir / f"{stem}.interfaces.json").write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    with (args.out_dir / f"{stem}.interface_pairs.csv").open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle)
        writer.writerow(["chain_a", "resseq_a", "resname_a", "chain_b", "resseq_b", "resname_b", "min_heavy_angstrom", "polar_pairs", "salt_bridge_pairs", "ca_within_cutoff"])
        writer.writerows(rows)
    print(f"Wrote {stem}.interfaces.json and {stem}.interface_pairs.csv to {args.out_dir}")
    for p in report["pairs"]:
        if p["heavy_contact_pairs"]:
            print(f"  {p['chain_a']}-{p['chain_b']}: heavy_pairs={p['heavy_contact_pairs']} interface_residues={len(p['interface_residues_a'])}/{len(p['interface_residues_b'])} hbond={p['hydrogen_bond_contacts']} salt={p['salt_bridge_contacts']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
