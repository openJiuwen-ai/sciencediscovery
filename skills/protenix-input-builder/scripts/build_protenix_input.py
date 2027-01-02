#!/usr/bin/env python3
"""Build a Protenix / AlphaFold3-style inference JSON from local PDB or FASTA files.

Standard library only. Protein, DNA, RNA, ligand (CCD_ code, glycans as
one multi-CCD ligand) and ion entities are recognised, identical entities
are merged with `count` and explicit chain `id`s, modified residues are
reported (parent amino acid in the sequence, optional CCD modifications),
and protein-ligand covalent links are emitted as `covalent_bonds`.
Non-standard residues that cannot be mapped stop the build unless told
otherwise. Writes <name>.json, <name>.chain_map.json and <name>.report.md.
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from collections import Counter, OrderedDict, defaultdict
from pathlib import Path

AA3 = {
    "ALA": "A", "ARG": "R", "ASN": "N", "ASP": "D", "CYS": "C", "GLN": "Q", "GLU": "E",
    "GLY": "G", "HIS": "H", "ILE": "I", "LEU": "L", "LYS": "K", "MET": "M", "PHE": "F",
    "PRO": "P", "SER": "S", "THR": "T", "TRP": "W", "TYR": "Y", "VAL": "V",
}
PARENT = {
    "MSE": "MET", "FME": "MET", "MHO": "MET", "SEC": "CYS", "CME": "CYS", "CSD": "CYS",
    "CSO": "CYS", "CSX": "CYS", "OCS": "CYS", "PYL": "LYS", "MLY": "LYS", "KCX": "LYS",
    "M3L": "LYS", "HSD": "HIS", "HSE": "HIS", "HSP": "HIS", "HID": "HIS", "HIE": "HIS",
    "HIP": "HIS", "ASH": "ASP", "GLH": "GLU", "LYN": "LYS", "CYX": "CYS", "SEP": "SER",
    "TPO": "THR", "PTR": "TYR", "PCA": "GLU", "MLE": "LEU", "DAL": "ALA", "ABA": "ALA",
    "NLE": "LEU", "ORN": "LYS", "SAR": "GLY", "DAB": "LYS", "HYP": "PRO",
}
DNA3 = {"DA": "A", "DT": "T", "DG": "G", "DC": "C", "DU": "U", "DI": "I", "5MC": "C", "6MA": "A"}
RNA3 = {"A": "A", "U": "U", "G": "G", "C": "C", "I": "I", "PSU": "U", "5MU": "U", "M2G": "G", "H2U": "U"}
WATER = {"HOH", "WAT", "DOD"}
IONS = {
    "NA", "CL", "MG", "K", "ZN", "CA", "MN", "FE", "NI", "CO", "CU", "CD", "HG", "PB", "BA",
    "SR", "CS", "LI", "RB", "AG", "AU", "PT", "PD", "CR", "V", "MO", "W", "SE", "BR", "I", "F",
}
# Common monosaccharide CCD codes: a HETATM chain built only from these is one glycan ligand.
SUGARS = {"NAG", "BMA", "MAN", "GAL", "GLC", "FUC", "SIA", "BGC", "XYP", "ADA", "KDO", "MUR", "LOB", "SLD"}
POLYMER_KNOWN = set(AA3) | set(PARENT) | set(DNA3) | set(RNA3)


class BuildError(Exception):
    pass


def read_pdb(path: Path):
    """Return residues (ordered) and atoms of the first model."""
    residues: "OrderedDict[tuple, dict]" = OrderedDict()
    atoms = []
    malformed = 0
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        if line.startswith("ENDMDL"):
            break
        if not line.startswith(("ATOM  ", "HETATM")) or len(line) < 54:
            if line.startswith(("ATOM  ", "HETATM")):
                malformed += 1
            continue
        try:
            atom = {
                "record": line[:6].strip(), "name": line[12:16].strip(), "altloc": line[16].strip(),
                "resname": line[17:20].strip().upper(), "chain": line[21].strip() or "_",
                "resseq": int(line[22:26]), "icode": line[26].strip(),
                "x": float(line[30:38]), "y": float(line[38:46]), "z": float(line[46:54]),
            }
        except ValueError:
            malformed += 1
            continue
        if not (math.isfinite(atom["x"]) and math.isfinite(atom["y"]) and math.isfinite(atom["z"])):
            malformed += 1
            continue
        if atom["altloc"] and atom["altloc"] != "A":
            continue
        atoms.append(atom)
        key = (atom["chain"], atom["resseq"], atom["icode"], atom["resname"])
        residues.setdefault(key, {"record": atom["record"], "resname": atom["resname"], "chain": atom["chain"],
                                   "resseq": atom["resseq"], "icode": atom["icode"], "atoms": []})["atoms"].append(atom)
    return list(residues.values()), atoms, malformed


def read_fasta(path: Path):
    records, header, seq = [], None, []
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        if line.startswith(">"):
            if header is not None:
                records.append((header, "".join(seq)))
            header, seq = line[1:], []
        elif header is None:
            raise BuildError(f"{path}: sequence before the first '>' header")
        else:
            seq.append(line)
    if header is not None:
        records.append((header, "".join(seq)))
    return records


def polymer_kind(residues: list[dict]) -> str:
    """Vote on the polymer type of a chain.

    Water and ions never vote. Residues recorded as ATOM that are not in any
    known table still vote as protein so that an all-unknown ATOM chain reaches
    the --nonstandard policy instead of silently becoming a ligand.
    """
    counts = Counter()
    for r in residues:
        n = r["resname"]
        if n in WATER or n in IONS:
            continue
        if n in AA3 or n in PARENT:
            counts["protein"] += 1
        elif n in DNA3:
            counts["dna"] += 1
        elif n in RNA3:
            counts["rna"] += 1
        elif r["record"] == "ATOM":
            counts["protein"] += 1
        else:
            counts["ligand"] += 1
    return counts.most_common(1)[0][0] if counts else "empty"


def protein_entity(residues: list[dict], args, report: dict) -> dict:
    seq, modifications, unknown = [], [], []
    for position, r in enumerate(residues, 1):
        name = r["resname"]
        if name in AA3:
            seq.append(AA3[name])
            continue
        if args.nonstandard == "error":
            unknown.append(f"{r['chain']}:{r['resseq']}{r['icode']} {name}")
        elif name in PARENT:
            seq.append(AA3[PARENT[name]])
            if args.modifications:
                modifications.append({"ptmType": f"CCD_{name}", "ptmPosition": position})
            report["modified_residues"].append(f"{r['chain']}:{r['resseq']}{r['icode']} {name}->{PARENT[name]}")
        elif args.nonstandard == "X":
            seq.append("X")
            report["unknown_as_X"].append(f"{r['chain']}:{r['resseq']}{r['icode']} {name}")
        else:
            raise BuildError(f"residue {name} at {r['chain']}:{r['resseq']}{r['icode']} has no parent amino acid; "
                             "use --nonstandard X to keep it as X or --nonstandard error to stop")
    if unknown:
        raise BuildError("non-standard residues found with --nonstandard error: " + ", ".join(unknown))
    chain = {"sequence": "".join(seq), "count": 1, "id": [residues[0]["chain"]]}
    if modifications:
        chain["modifications"] = modifications
    return {"proteinChain": chain}


def nucleic_entity(residues: list[dict], table: dict, label: str) -> dict:
    seq = "".join(table.get(r["resname"], "N") for r in residues)
    if "N" in seq:
        bad = sorted({r["resname"] for r in residues if r["resname"] not in table})
        raise BuildError(f"{label} chain {residues[0]['chain']} has residues outside the supported alphabet: {', '.join(bad)}")
    key = "dnaSequence" if label == "dna" else "rnaSequence"
    return {key: {"sequence": seq, "count": 1, "id": [residues[0]["chain"]]}}


def pdb_members(residues: list[dict], args, report: dict, source: str) -> list[dict]:
    """Turn one PDB file's residues into unmerged entity members."""
    by_chain: "OrderedDict[str, list[dict]]" = OrderedDict()
    for r in residues:
        by_chain.setdefault(r["chain"], []).append(r)
    members: list[dict] = []
    ion_members: list[dict] = []
    for chain, chain_residues in by_chain.items():
        # Water is always skipped; ions are handled first regardless of the chain they sit in.
        kept = []
        for r in chain_residues:
            if r["resname"] in WATER:
                continue
            if r["resname"] in IONS:
                ion_members.append({
                    "entity": {"ion": {"ion": r["resname"], "count": 1}},
                    "kind": "ion", "chain": None, "length": 1, "residues": [r], "copy": 1,
                    "source": source, "map_label": None, "map_info": None,
                })
            else:
                kept.append(r)
        if not kept:
            continue
        kind = polymer_kind(kept)
        polymer: list[dict] = []
        ligand_residues: list[dict] = []
        if kind in {"protein", "dna", "rna"}:
            # ATOM-record residues stay in the polymer even when unknown; HETATM residues that are
            # not known polymer residues become ligands.
            polymer = [r for r in kept if r["resname"] in POLYMER_KNOWN or r["record"] == "ATOM"]
            ligand_residues = [r for r in kept if r not in polymer]
            entity = protein_entity(polymer, args, report) if kind == "protein" else nucleic_entity(polymer, DNA3 if kind == "dna" else RNA3, kind)
            members.append({
                "entity": entity, "kind": kind, "chain": chain, "length": len(polymer), "residues": polymer,
                "copy": 1, "source": source, "map_label": chain,
                "map_info": {"kind": kind, "length": len(polymer)},
            })
        else:
            ligand_residues = kept
        if ligand_residues:
            if not args.ligands:
                report["skipped_ligands"].extend(f"{chain}:{r['resseq']} {r['resname']}" for r in ligand_residues)
                continue
            names = [r["resname"] for r in ligand_residues]
            if len(ligand_residues) > 1 and all(n in SUGARS for n in names):
                glycan_id = f"{chain}-glycan-{ligand_residues[0]['resseq']}{ligand_residues[0]['icode']}".replace(" ", "")
                members.append({
                    "entity": {"ligand": {"ligand": "CCD_" + "_".join(names), "count": 1, "id": [glycan_id]}},
                    "kind": "glycan", "chain": chain, "length": len(ligand_residues), "residues": ligand_residues,
                    "copy": 1, "source": source, "map_label": chain,
                    "map_info": {"kind": "glycan", "components": names},
                })
                report["glycans"].append(f"{chain}: {'-'.join(names)}")
            else:
                for r in ligand_residues:
                    label = f"{chain}:{r['resseq']}{r['icode']}"
                    lig_id = f"{chain}-ligand-{r['resseq']}{r['icode']}".replace(" ", "")
                    members.append({
                        "entity": {"ligand": {"ligand": f"CCD_{r['resname']}", "count": 1, "id": [lig_id]}},
                        "kind": "ligand", "chain": chain, "length": 1, "residues": [r], "copy": 1,
                        "source": source, "map_label": label,
                        "map_info": {"kind": "ligand", "resname": r["resname"]},
                    })
    return members + ion_members


def fasta_members(records, args, report, source: str) -> list[dict]:
    members = []
    for header, seq in records:
        chain_id = header.split("|")[0].split()[0] or f"seq{len(members) + 1}"
        upper = seq.upper().replace("*", "")
        if not upper:
            raise BuildError(f"empty sequence for {header}")
        alphabet = set(upper)
        if alphabet <= set("ACGT") and "T" in alphabet:
            entity = {"dnaSequence": {"sequence": upper, "count": 1, "id": [chain_id]}}
            kind = "dna"
        elif alphabet <= set("ACGU") and "U" in alphabet:
            entity = {"rnaSequence": {"sequence": upper, "count": 1, "id": [chain_id]}}
            kind = "rna"
        elif alphabet <= set(AA3.values()) | {"X"}:
            if "X" in alphabet and args.nonstandard == "error":
                raise BuildError(f"{header}: sequence contains X")
            inner = {"sequence": upper, "count": 1, "id": [chain_id]}
            if args.msa_dir:
                msa = Path(args.msa_dir) / f"{chain_id}.a3m"
                if msa.is_file():
                    inner["unpairedMsaPath"] = str(msa.resolve())
                else:
                    report["missing_msa"].append(str(msa))
            if args.pairing_msa_dir:
                msa = Path(args.pairing_msa_dir) / f"{chain_id}.a3m"
                if msa.is_file():
                    inner["pairedMsaPath"] = str(msa.resolve())
            entity = {"proteinChain": inner}
            kind = "protein"
        else:
            raise BuildError(f"{header}: sequence is not protein, DNA or RNA")
        members.append({
            "entity": entity, "kind": kind, "chain": chain_id, "length": len(upper), "residues": [],
            "copy": 1, "source": source, "map_label": chain_id,
            "map_info": {"kind": kind, "length": len(upper)},
        })
    return members


def _inner_without_id(entity: dict) -> tuple:
    key = next(iter(entity))
    inner = {k: v for k, v in entity[key].items() if k not in {"id", "count"}}
    return key, json.dumps(inner, sort_keys=True, ensure_ascii=False)


def merge_members(members: list[dict], args, report: dict, sources: list[str]):
    """Merge identical entity members across all inputs; assign copy numbers and unique chain ids."""
    merged: list[dict] = []
    lookup: dict[tuple, dict] = {}
    for member in members:
        sig = _inner_without_id(member["entity"])
        target = lookup.get(sig)
        if target is None:
            target = {"entity": {}, "kind": member["kind"], "members": []}
            lookup[sig] = target
            merged.append(target)
        target["members"].append(member)
    chain_map: "OrderedDict[str, dict]" = OrderedDict()
    used_ids: set[str] = set()
    multi_source = len(sources) > 1
    for index, target in enumerate(merged, 1):
        key = next(iter(target["members"][0]["entity"]))
        base_inner = {k: v for k, v in target["members"][0]["entity"][key].items() if k not in {"id", "count"}}
        ids: list[str] = []
        for copy, member in enumerate(target["members"], 1):
            member["copy"] = copy
            member["kind"] = target["kind"]
            inner = member["entity"][key]
            if "id" in inner:
                raw_id = inner["id"][0]
                new_id = raw_id
                suffix = 1
                while new_id in used_ids:
                    suffix += 1
                    new_id = f"{raw_id}_{suffix}"
                if new_id != raw_id:
                    report["renamed_ids"].append(f"{raw_id} -> {new_id}")
                used_ids.add(new_id)
                ids.append(new_id)
                member["output_id"] = new_id
            if member["map_label"] is not None:
                base_key = f"{member['source']}:{member['map_label']}" if multi_source else member["map_label"]
                map_key = base_key
                suffix = 1
                while map_key in chain_map and chain_map[map_key].get("entity") != index:
                    suffix += 1
                    map_key = f"{base_key}_{suffix}"
                entry = dict(member["map_info"])
                entry.update({"entity": index, "copy": copy, "source": member["source"]})
                if "output_id" in member:
                    entry["id"] = member["output_id"]
                chain_map[map_key] = entry
        entity_inner = dict(base_inner)
        if ids:
            entity_inner["id"] = ids
        entity_inner["count"] = len(target["members"])
        target["entity"] = {key: entity_inner}
        if target["kind"] == "ion":
            report.setdefault("ion_entities", []).append(
                {"entity": index, "ion": entity_inner["ion"], "count": entity_inner["count"]})
    bonds = detect_covalent_bonds(merged, args, report) if args.covalent_bonds else []
    return merged, chain_map, bonds


def detect_covalent_bonds(merged: list[dict], args, report: dict) -> list[dict]:
    """Polymer-ligand atom pairs closer than --bond-cutoff become covalent_bonds."""
    bonds = []
    polymers = [(i, m) for i, t in enumerate(merged, 1) if t["kind"] in {"protein", "dna", "rna"} for m in t["members"]]
    ligands = [(i, m) for i, t in enumerate(merged, 1) if t["kind"] in {"ligand", "glycan"} for m in t["members"]]
    for p_index, p in polymers:
        p_atoms = [(pos, r, a) for pos, r in enumerate(p["residues"], 1) for a in r["atoms"]]
        for l_index, l in ligands:
            for part, r in enumerate(l["residues"], 1):
                for a in r["atoms"]:
                    for pos, pres, patom in p_atoms:
                        d = math.dist((a["x"], a["y"], a["z"]), (patom["x"], patom["y"], patom["z"]))
                        if d > args.bond_cutoff:
                            continue
                        if a["resname"] in IONS or pres["resname"] in IONS:
                            continue
                        bonds.append({
                            "entity1": p_index, "copy1": p["copy"],
                            "position1": pos, "atom1": patom["name"],
                            "entity2": l_index, "copy2": l["copy"],
                            "position2": part if l.get("kind") == "glycan" else 1, "atom2": a["name"],
                        })
                        report["covalent_bonds"].append(
                            f"entity {p_index} copy {p['copy']} residue {pres['resseq']} {pres['resname']} {patom['name']}"
                            f" -- entity {l_index} copy {l['copy']} {r['resname']} {a['name']} ({d:.2f} Å)")
    return bonds


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("inputs", nargs="+", type=Path, help="PDB and/or FASTA files (one job is built from all of them)")
    parser.add_argument("--name", required=True, help="job name written to the JSON `name` field and used as the output stem")
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--nonstandard", choices=["parent", "X", "error"], default="parent",
                        help="residues with a known parent keep the parent amino acid; 'X' writes X for any unknown residue; 'error' stops on any non-standard residue")
    parser.add_argument("--no-modifications", dest="modifications", action="store_false",
                        help="do not emit CCD modifications for residues such as MSE (sequence still uses the parent amino acid)")
    parser.add_argument("--ligands", dest="ligands", action="store_false", help="skip HETATM ligands (ions are still written)")
    parser.add_argument("--no-covalent-bonds", dest="covalent_bonds", action="store_false",
                        help="do not detect polymer-ligand covalent bonds")
    parser.add_argument("--bond-cutoff", type=float, default=1.8, help="atom distance below which a polymer-ligand pair is a covalent bond (Å)")
    parser.add_argument("--msa-dir", type=Path, default=None, help="FASTA mode: directory with <chain>.a3m files for unpairedMsaPath")
    parser.add_argument("--pairing-msa-dir", type=Path, default=None, help="FASTA mode: directory with <chain>.a3m files for pairedMsaPath")
    args = parser.parse_args()
    if not 1.0 <= args.bond_cutoff <= 3.0:
        parser.error("--bond-cutoff must be between 1.0 and 3.0 Å")
    report = {"modified_residues": [], "unknown_as_X": [], "glycans": [], "skipped_ligands": [], "ions": [],
              "covalent_bonds": [], "missing_msa": [], "renamed_ids": []}
    try:
        members: list[dict] = []
        sources: list[str] = []
        malformed = 0
        for path_index, path in enumerate(args.inputs, 1):
            if not path.is_file():
                raise BuildError(f"input file not found: {path}")
            source = f"in{path_index}"
            sources.append(source)
            if path.suffix.lower() in {".fa", ".fasta", ".faa", ".fna"}:
                members.extend(fasta_members(read_fasta(path), args, report, source))
            else:
                residues, _atoms, bad = read_pdb(path)
                malformed += bad
                if not residues:
                    raise BuildError(f"{path}: no ATOM/HETATM records")
                members.extend(pdb_members(residues, args, report, source))
        if not members:
            raise BuildError("no entities were built")
        rebuilt, chain_map, bonds = merge_members(members, args, report, sources)
        sequences = [t["entity"] for t in rebuilt]
        job = {"name": args.name, "sequences": sequences}
        if bonds:
            job["covalent_bonds"] = bonds
        final_map: OrderedDict = OrderedDict()
        for label, entry in chain_map.items():
            entry = dict(entry)
            idx = int(entry.pop("source").split("in")[-1]) - 1
            entry["source"] = str(args.inputs[idx])
            final_map[label] = entry
        report["ions"] = [f"{item['ion']} x{item['count']}" for item in report.get("ion_entities", [])]
        args.out_dir.mkdir(parents=True, exist_ok=True)
        (args.out_dir / f"{args.name}.json").write_text(json.dumps([job], indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        (args.out_dir / f"{args.name}.chain_map.json").write_text(
            json.dumps({"name": args.name, "entity_count": len(sequences), "chains": final_map,
                        "ions": report.get("ion_entities", []), "renamed_ids": report["renamed_ids"],
                        "malformed_atom_records": malformed}, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        lines = [f"# Protenix input report: {args.name}", "", f"- Entities: {len(sequences)}; covalent bonds: {len(bonds)}; malformed atom records: {malformed}", ""]
        for index, target in enumerate(rebuilt, 1):
            key = next(iter(target["entity"]))
            inner = target["entity"][key]
            desc = inner.get("sequence", inner.get("ligand", inner.get("ion", "")))
            lines.append(f"{index}. {key} count={inner['count']} ids={inner.get('id', [])} length={len(desc)} {desc[:60]}")
        for title, key in (("Modified residues", "modified_residues"), ("Unknown residues written as X", "unknown_as_X"), ("Glycan ligands", "glycans"),
                           ("Skipped ligands", "skipped_ligands"), ("Ions", "ions"), ("Covalent bonds", "covalent_bonds"),
                           ("Renamed duplicate chain ids", "renamed_ids"), ("Missing MSA files", "missing_msa")):
            if report[key]:
                lines += ["", f"## {title}", ""] + [f"- {item}" for item in report[key]]
        (args.out_dir / f"{args.name}.report.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    except BuildError as error:
        print(f"error: {error}", file=sys.stderr)
        return 2
    print(f"Wrote {args.name}.json, {args.name}.chain_map.json, {args.name}.report.md to {args.out_dir}")
    for index, target in enumerate(rebuilt, 1):
        key = next(iter(target["entity"]))
        inner = target["entity"][key]
        print(f"  entity {index}: {key} count={inner['count']} ids={inner.get('id', [])}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
