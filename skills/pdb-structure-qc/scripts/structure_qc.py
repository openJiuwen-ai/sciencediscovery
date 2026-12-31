#!/usr/bin/env python3
"""First-pass quality control for a local PDB file (standard library only).

Reads the first model, classifies every residue and reports per-chain
composition, numbering gaps, non-standard residues (with parent amino
acid), missing backbone atoms, alternate locations, occupancy, B-factors,
ligands / ions / nucleic acids and heavy-atom clash pairs. Writes JSON
(full), CSV (one row per chain) and a Markdown summary. Nothing here
predicts biology: it only describes what the file contains.
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import sys
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from pathlib import Path

AA3 = {
    "ALA": "A", "ARG": "R", "ASN": "N", "ASP": "D", "CYS": "C", "GLN": "Q", "GLU": "E",
    "GLY": "G", "HIS": "H", "ILE": "I", "LEU": "L", "LYS": "K", "MET": "M", "PHE": "F",
    "PRO": "P", "SER": "S", "THR": "T", "TRP": "W", "TYR": "Y", "VAL": "V",
}
# Non-standard residue name -> parent standard amino acid.
PARENT = {
    "MSE": "MET", "FME": "MET", "MHO": "MET", "SEC": "CYS", "CME": "CYS", "CSD": "CYS",
    "CSO": "CYS", "CSX": "CYS", "OCS": "CYS", "PYL": "LYS", "MLY": "LYS", "KCX": "LYS",
    "M3L": "LYS", "HSD": "HIS", "HSE": "HIS", "HSP": "HIS", "HID": "HIS", "HIE": "HIS",
    "HIP": "HIS", "ASH": "ASP", "GLH": "GLU", "LYN": "LYS", "CYX": "CYS", "SEP": "SER",
    "TPO": "THR", "PTR": "TYR", "PCA": "GLU", "MLE": "LEU", "DAL": "ALA", "ABA": "ALA",
    "NLE": "LEU", "ORN": "LYS", "SAR": "GLY", "DAB": "LYS", "HYP": "PRO",
}
NUCLEIC = {"DA", "DT", "DG", "DC", "A", "U", "G", "C", "I", "DU", "PSU", "5MC", "6MA"}
WATER = {"HOH", "WAT", "DOD"}
IONS = {
    "NA", "CL", "MG", "K", "ZN", "CA", "MN", "FE", "NI", "CO", "CU", "CD", "HG", "PB", "BA",
    "SR", "CS", "LI", "RB", "AG", "AU", "PT", "PD", "CR", "V", "MO", "W", "SE", "BR", "I", "F",
}
BACKBONE = {"N", "CA", "C", "O"}
POLYMER = {"protein", "protein-modified", "protein-unknown", "nucleic"}
# Atoms through which consecutive polymer residues are covalently joined.
LINKER = {"C", "N", "O", "OXT", "P", "OP1", "OP2", "OP3", "O3'", "O5'", "O5*"}


@dataclass
class Atom:
    record: str
    serial: int
    name: str
    altloc: str
    resname: str
    chain: str
    resseq: int
    icode: str
    x: float
    y: float
    z: float
    occ: float
    bfactor: float
    element: str


@dataclass
class Residue:
    record: str
    resname: str
    chain: str
    resseq: int
    icode: str
    atoms: list[Atom] = field(default_factory=list)
    altloc_atoms: int = 0


def guess_element(name_field: str) -> str:
    name = name_field.strip()
    if not name:
        return ""
    # PDB atom-name alignment: a leading digit (e.g. "1HB") is not part of the element.
    if name_field[0].isdigit():
        return name[1:2].upper()
    # A name that starts in column 13 (no leading space) starts its element in column 13.
    if not name_field[0].isspace():
        return name[:2].upper()
    return name[0].upper()


def parse_atom(line: str) -> Atom | None:
    if not line.startswith(("ATOM  ", "HETATM")) or len(line) < 54:
        return None
    try:
        atom = Atom(
            record=line[:6].strip(),
            serial=int(line[6:11]),
            name=line[12:16].strip(),
            altloc=line[16].strip(),
            resname=line[17:20].strip().upper(),
            chain=line[21].strip() or "_",
            resseq=int(line[22:26]),
            icode=line[26].strip(),
            x=float(line[30:38]),
            y=float(line[38:46]),
            z=float(line[46:54]),
            occ=float(line[54:60]) if line[54:60].strip() else 1.0,
            bfactor=float(line[60:66]) if line[60:66].strip() else 0.0,
            element=(line[76:78].strip().upper() or guess_element(line[12:16])),
        )
    except ValueError:
        return None
    for value in (atom.x, atom.y, atom.z, atom.occ, atom.bfactor):
        if not math.isfinite(value):
            return None
    return atom


def read_pdb(path: Path):
    """Return (atoms, residues, malformed_count, header) for the first model."""
    atoms: list[Atom] = []
    residues: dict[tuple, Residue] = {}
    order: list[tuple] = []
    malformed = 0
    header = {"header": "", "title": "", "experiment": "", "resolution_angstrom": None}
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        if line.startswith("ENDMDL"):
            break
        if line.startswith("HEADER"):
            header["header"] = line[10:].strip()
        elif line.startswith("TITLE "):
            header["title"] = (header["title"] + " " + line[10:].strip()).strip()
        elif line.startswith("EXPDTA"):
            header["experiment"] = line[10:].strip()
        elif line.startswith("REMARK   2 RESOLUTION.") and header["resolution_angstrom"] is None:
            try:
                header["resolution_angstrom"] = float(line[22:30])
            except ValueError:
                pass
        atom = parse_atom(line)
        if atom is None:
            if line.startswith(("ATOM  ", "HETATM")):
                malformed += 1
            continue
        atoms.append(atom)
        rkey = (atom.chain, atom.resseq, atom.icode, atom.resname, atom.record)
        res = residues.get(rkey)
        if res is None:
            res = Residue(atom.record, atom.resname, atom.chain, atom.resseq, atom.icode)
            residues[rkey] = res
            order.append(rkey)
        if atom.altloc and atom.altloc != "A":
            res.altloc_atoms += 1  # counted, not analysed
        else:
            res.atoms.append(atom)
    return atoms, [residues[k] for k in order], malformed, header


def residue_class(res: Residue) -> str:
    if res.resname in AA3:
        return "protein"
    if res.resname in PARENT:
        return "protein-modified"
    if res.resname in NUCLEIC:
        return "nucleic"
    if res.resname in WATER:
        return "water"
    if res.resname in IONS:
        return "ion"
    if res.record == "HETATM":
        return "ligand"
    if res.record == "ATOM":
        return "protein-unknown"
    return "other"


def find_clashes(atoms: list[Atom], residues: list[Residue], cutoff: float) -> list[dict]:
    """Non-bonded heavy-atom pairs closer than `cutoff`, excluding metals and
    atoms that join consecutive polymer residues."""
    heavy = [a for a in atoms if a.element and a.element not in {"H", "D"} and a.element not in IONS and a.occ > 0]
    res_index = {id(a): idx for idx, res in enumerate(residues) for a in res.atoms}
    polymer_rank: dict[tuple, int] = {}
    rank = 0
    for res in residues:
        if residue_class(res) in POLYMER:
            rank += 1
            polymer_rank[(res.chain, res.resseq, res.icode)] = rank
    cell = max(cutoff, 0.1)
    grid: dict[tuple[int, int, int], list[Atom]] = defaultdict(list)
    for a in heavy:
        grid[(int(a.x // cell), int(a.y // cell), int(a.z // cell))].append(a)
    clashes: list[dict] = []
    seen: set[tuple[int, int]] = set()
    for (i, j, k), bucket in grid.items():
        neighbours = [b for di in (-1, 0, 1) for dj in (-1, 0, 1) for dk in (-1, 0, 1) for b in grid.get((i + di, j + dj, k + dk), ())]
        for a in bucket:
            for b in neighbours:
                if a.serial >= b.serial or (a.serial, b.serial) in seen:
                    continue
                ra, rb = res_index.get(id(a)), res_index.get(id(b))
                if ra is None or rb is None or ra == rb:
                    continue
                res_a, res_b = residues[ra], residues[rb]
                d = math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2)
                if d >= cutoff:
                    continue
                seen.add((a.serial, b.serial))
                bonded = (
                    res_a.chain == res_b.chain
                    and abs(polymer_rank.get((res_a.chain, res_a.resseq, res_a.icode), -99) - polymer_rank.get((res_b.chain, res_b.resseq, res_b.icode), -99)) == 1
                    and a.name in LINKER and b.name in LINKER
                )
                if bonded:
                    continue
                clashes.append({
                    "atom_1": f"{res_a.chain}:{res_a.resseq}{res_a.icode}:{res_a.resname}:{a.name}",
                    "atom_2": f"{res_b.chain}:{res_b.resseq}{res_b.icode}:{res_b.resname}:{b.name}",
                    "distance_angstrom": round(d, 2),
                })
    clashes.sort(key=lambda c: (c["distance_angstrom"], c["atom_1"], c["atom_2"]))
    return clashes


def analyse_chain(chain: str, residues: list[Residue]) -> dict:
    prot = [r for r in residues if residue_class(r) in {"protein", "protein-modified", "protein-unknown"}]
    info: dict = {"chain": chain, "protein_residues": len(prot), "residue_count": len(residues)}
    if not prot:
        classes = Counter(residue_class(r) for r in residues)
        info["kind"] = classes.most_common(1)[0][0] if classes else "empty"
        info["components"] = dict(sorted(Counter(r.resname for r in residues).items()))
        info["residue_range"] = [residues[0].resseq, residues[-1].resseq]
        return info
    info["kind"] = "protein"
    sequence = "".join(AA3.get(r.resname) or AA3.get(PARENT.get(r.resname, ""), "X") for r in prot)
    info["sequence"] = sequence
    info["composition"] = dict(sorted(Counter(sequence).items()))
    nonstandard = sorted({r.resname for r in prot if r.resname not in AA3 and r.resname in PARENT})
    info["nonstandard_residues"] = [
        {"resname": n, "parent": PARENT[n], "count": sum(1 for r in prot if r.resname == n)} for n in nonstandard
    ]
    unknown = sorted({r.resname for r in prot if r.resname not in AA3 and r.resname not in PARENT})
    info["unknown_residues"] = [
        {"resname": n, "count": sum(1 for r in prot if r.resname == n),
         "positions": [f"{r.resseq}{r.icode}" for r in prot if r.resname == n]} for n in unknown
    ]
    gaps = []
    for prev, cur in zip(prot, prot[1:]):
        if cur.icode or prev.icode:
            continue
        if cur.resseq - prev.resseq > 1:
            gaps.append({"after": prev.resseq, "before": cur.resseq, "missing_count": cur.resseq - prev.resseq - 1})
    info["numbering_gaps"] = gaps
    info["missing_residues_total"] = sum(g["missing_count"] for g in gaps)
    info["residue_range"] = [prot[0].resseq, prot[-1].resseq]
    missing_bb = []
    for r in prot:
        absent = sorted(BACKBONE - {a.name for a in r.atoms})
        if absent:
            missing_bb.append({"residue": f"{r.resseq}{r.icode}", "resname": r.resname, "missing": absent})
    info["residues_missing_backbone"] = missing_bb
    info["residues_missing_backbone_count"] = len(missing_bb)
    info["residues_with_altloc"] = sum(1 for r in prot if r.altloc_atoms)
    info["atoms_occupancy_below_1"] = sum(1 for r in prot for a in r.atoms if a.occ < 1.0)
    bvals = [a.bfactor for r in prot for a in r.atoms if a.name == "CA"]
    if bvals:
        info["bfactor_ca"] = {"min": round(min(bvals), 2), "mean": round(sum(bvals) / len(bvals), 2), "max": round(max(bvals), 2)}
    side = [a for r in prot for a in r.atoms if a.name not in BACKBONE]
    info["sidechain_atoms_per_residue"] = round(len(side) / len(prot), 2)
    return info


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("pdb", type=Path)
    parser.add_argument("--out-dir", type=Path, required=True, help="where JSON/CSV/Markdown are written")
    parser.add_argument("--stem", default=None, help="output file stem (default: the PDB file stem)")
    parser.add_argument("--clash-cutoff", type=float, default=2.0, help="heavy-atom distance below which a non-bonded pair is a clash (Å)")
    parser.add_argument("--max-clashes", type=int, default=None, help="exit 3 when more clash pairs than this")
    parser.add_argument("--max-missing-backbone", type=int, default=None, help="exit 3 when more residues lack backbone atoms than this")
    args = parser.parse_args()
    if not 0.5 <= args.clash_cutoff <= 5.0:
        parser.error("--clash-cutoff must be between 0.5 and 5.0 Å")
    if not args.pdb.is_file():
        print(f"error: PDB file not found: {args.pdb}", file=sys.stderr)
        return 2
    atoms, residues, malformed, header = read_pdb(args.pdb)
    if not atoms:
        print(f"error: no ATOM/HETATM records in {args.pdb}", file=sys.stderr)
        return 2

    by_chain: dict[str, list[Residue]] = defaultdict(list)
    chain_order: list[str] = []
    for r in residues:
        if r.chain not in by_chain:
            chain_order.append(r.chain)
        by_chain[r.chain].append(r)
    chains = [analyse_chain(c, by_chain[c]) for c in chain_order]

    het = [r for r in residues if residue_class(r) in {"ligand", "ion", "nucleic"}]
    hetero = []
    for name in sorted({r.resname for r in het}):
        members = [r for r in het if r.resname == name]
        hetero.append({"resname": name, "class": residue_class(members[0]), "count": len(members), "chains": sorted({r.chain for r in members})})
    waters = sum(1 for r in residues if residue_class(r) == "water")
    clashes = find_clashes(atoms, residues, args.clash_cutoff)
    protein_chains = [c for c in chains if c["kind"] == "protein"]
    result = {
        "input": str(args.pdb),
        "header": header,
        "atom_records": len(atoms),
        "malformed_atom_records": malformed,
        "residue_records": len(residues),
        "protein_chains": len(protein_chains),
        "chains": chains,
        "hetero_groups": hetero,
        "water_molecules": waters,
        "clashes": {"cutoff_angstrom": args.clash_cutoff, "count": len(clashes), "pairs": clashes[:200]},
        "totals": {
            "nonstandard_residue_types": sorted({n["resname"] for c in protein_chains for n in c["nonstandard_residues"]}),
            "unknown_residue_types": sorted({n["resname"] for c in protein_chains for n in c.get("unknown_residues", [])}),
            "missing_backbone_residues": sum(c["residues_missing_backbone_count"] for c in protein_chains),
            "numbering_gap_residues": sum(c["missing_residues_total"] for c in protein_chains),
            "clash_pairs": len(clashes),
        },
        "limitations": [
            "Only the first model is read; alternate locations other than blank or A are counted but not analysed.",
            "A clash is a geometric observation below the cutoff, not a judgement about the model.",
            "Pairs closer than about 1.7 Å between a protein and a HETATM group usually mark a covalent link (check LINK records), not a clash.",
            "Numbering gaps follow residue numbering only; unresolved loop sizes are not inferred from SEQRES.",
        ],
    }

    args.out_dir.mkdir(parents=True, exist_ok=True)
    stem = args.stem or args.pdb.stem
    (args.out_dir / f"{stem}.qc.json").write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    with (args.out_dir / f"{stem}.qc.chains.csv").open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle)
        writer.writerow(["chain", "kind", "protein_residues", "residue_range", "nonstandard_types", "missing_backbone", "gap_residues", "bfactor_ca_mean", "altloc_residues"])
        for c in chains:
            writer.writerow([
                c["chain"], c["kind"], c["protein_residues"], "-".join(map(str, c.get("residue_range", []))),
                len(c.get("nonstandard_residues", [])), c.get("residues_missing_backbone_count", 0),
                c.get("missing_residues_total", 0), c.get("bfactor_ca", {}).get("mean", ""), c.get("residues_with_altloc", ""),
            ])
    lines = [
        f"# Structure QC: {stem}", "",
        f"- Input: `{args.pdb}`",
        f"- Title: {header['title'] or 'n/a'}",
        f"- Experiment: {header['experiment'] or 'n/a'}; resolution: {header['resolution_angstrom'] or 'n/a'} Å",
        f"- Protein chains: {len(protein_chains)}; atoms: {len(atoms)}; malformed records: {malformed}",
        f"- Non-standard residue types: {', '.join(result['totals']['nonstandard_residue_types']) or 'none'}",
        f"- Unknown residues written as X: {', '.join(result['totals']['unknown_residue_types']) or 'none'}",
        f"- Residues missing backbone atoms: {result['totals']['missing_backbone_residues']}",
        f"- Residues missing by numbering: {result['totals']['numbering_gap_residues']}",
        f"- Clash pairs (< {args.clash_cutoff} Å, heavy atoms, non-bonded): {len(clashes)}", "",
        "| Chain | Kind | Residues | Range | Non-standard | Missing backbone | Gap residues | <B>CA |",
        "|---|---|---|---|---|---|---|---|",
    ]
    for c in chains:
        lines.append("| {chain} | {kind} | {n} | {rng} | {ns} | {mb} | {gap} | {b} |".format(
            chain=c["chain"], kind=c["kind"], n=c["protein_residues"], rng="-".join(map(str, c.get("residue_range", []))),
            ns=len(c.get("nonstandard_residues", [])), mb=c.get("residues_missing_backbone_count", 0),
            gap=c.get("missing_residues_total", 0), b=c.get("bfactor_ca", {}).get("mean", "")))
    if result["totals"]["nonstandard_residue_types"]:
        lines += ["", "Non-standard residues are mapped to their parent amino acid in the sequence; confirm the downstream tool accepts them."]
    if clashes:
        lines += ["", "Closest clash pairs:", ""] + [f"- {c['atom_1']} ↔ {c['atom_2']} ({c['distance_angstrom']} Å)" for c in clashes[:10]]
    (args.out_dir / f"{stem}.qc.md").write_text("\n".join(lines) + "\n", encoding="utf-8")

    print(f"Wrote {stem}.qc.json, {stem}.qc.chains.csv, {stem}.qc.md to {args.out_dir}")
    print(f"protein_chains={len(protein_chains)} nonstandard={result['totals']['nonstandard_residue_types']} "
          f"missing_backbone={result['totals']['missing_backbone_residues']} gaps={result['totals']['numbering_gap_residues']} clashes={len(clashes)}")
    failed = False
    if args.max_clashes is not None and len(clashes) > args.max_clashes:
        print(f"FAIL: {len(clashes)} clash pairs exceed --max-clashes {args.max_clashes}", file=sys.stderr)
        failed = True
    if args.max_missing_backbone is not None and result["totals"]["missing_backbone_residues"] > args.max_missing_backbone:
        print(f"FAIL: {result['totals']['missing_backbone_residues']} residues lack backbone atoms, above --max-missing-backbone", file=sys.stderr)
        failed = True
    return 3 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
