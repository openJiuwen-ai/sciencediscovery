# Built-in Research Capabilities Reference

This page records the scientific connectors, Skills, and Specialists bundled with the current version. These inventories can change with releases; see [Core capabilities](../README.md#core-capabilities) for concepts and intended use.

## Built-in scientific connectors

| Research need | Included sources | Typical use |
| --- | --- | --- |
| Papers and preprints | PubMed, Europe PMC, arXiv, bioRxiv, medRxiv | Discover studies and retain identifiers and source links |
| Protein function and structure | UniProt, PDB | Query annotations, structure entries, and structure files |
| Genes and variants | Ensembl, ClinVar | Query genes, transcripts, variants, and annotations |
| Pathways and experimental data | Reactome, GEO | Find pathway information and public expression studies |
| Compounds and activity | ChEMBL | Query compounds, targets, and activity records |

When configured and available, the LLM Wiki connector can also search and read knowledge pages.

When a [Stevin](https://github.com/ThinkFlowLab/stevin) workspace runs on the same machine and is configured, the Stevin connector lets the Agent write mathematical claims on a Stevin page, ask for their Lean statements and proofs, search Mathlib, compile Lean, and cite a row that Stevin's Lean kernel marked `proved`. A person signs each statement on Stevin's own page, and the work is paid for by the Stevin installation's own model key and daily limit.

Bundled integration does not guarantee service availability, unrestricted downloads, or full-text access. Actual tools and connection state depend on the current Session.

## Built-in Skills

| Work area | Skill | Purpose |
| --- | --- | --- |
| Research organization and evidence briefs | `science-research-team`, `life-science-evidence-brief` | Organize literature/data research and produce traceable summaries |
| Retrieval, extraction, and writing | `literature-searcher`, `evidence-extractor`, `report-writer` | Move from source discovery to evidence extraction and synthesis |
| Computation and assessment | `code-engineer`, `result-evaluator` | Produce reproducible analyses and assess results |
| Citation and numerical checks | `citation-reviewer`, `computation-reviewer` | Check source support and numerical consistency |
| Material-design exploration | `creative-material-design`, `assessment-screening`, `insight-aggregator` | Propose candidates, assess perspectives, and summarize feedback |
| Autonomous research and artifact improvement | `idea-tree-team`, `evolve-design` | Prepare Idea Tree inputs and design/launch artifact evolution |
| Structures and antibody workflows | `structure-pocket-inspection`, `antibody-design` | Inspect structures and organize antibody-design workflows |
| Reusable methods | `skill-creator` | Draft reviewable Skill packages |
| Mathematical reasoning | `derivation-planning`, `adversarial-review`, `verbatim-citation`, `claim-testing`, `stevin-mathematics` | Answer as labelled steps, try to break an answer, cite a passage word for word, test a claim by program, and conduct a page of a Stevin workspace when that source is mounted |

A Skill being installed or available does not mean the model used it in a particular run. Inspect execution records and outputs.

## Built-in Specialists

| Specialist | Suitable work | Main delivery |
| --- | --- | --- |
| `literature-searcher` | Search academic sources, deduplicate, record coverage gaps | Source lists and retrieval notes |
| `evidence-extractor` | Extract findings, methods, statistics, and limits | Structured evidence with source anchors |
| `code-engineer` | Write, execute, and debug Python/R analyses | Scripts, results, and reproduction notes |
| `result-evaluator` | Assess accuracy, completeness, and robustness | Evaluation and revision guidance |
| `report-writer` | Synthesize existing summaries and source relationships | Final report |
| `creative-material-design` | Propose material candidates | Candidate material designs |
| `assessment-screener` | Assess material candidates from specified perspectives | Dimension-level evaluation and verification notes |
| `insight-aggregator` | Compare assessment results | Agreements, disagreements, and improvement insights |
| `mathematician` | Derive an answer in labelled steps, attack it, test a claim by program, and conduct a page of the person's Stevin workspace when the `stevin` source is mounted | A labelled derivation marked checked or unchecked, and the record a Stevin page gives |

Preset role names do not imply professional qualifications or independent scientific validation.

The `stevin` source is a separate proposal and is off by default; without it the Mathematician
delivers the labelled derivation and says it is unchecked. The five mathematics Skills work
without it, and a Skill stays mounted when the connector it can use is off.

## The four review outcomes

Citation and computation review reach one of four conclusions for each claim, and reports and review records must keep them apart:

| State | What it means | What it does not mean |
| --- | --- | --- |
| Supported (`SUPPORTED`) | Evidence in the locked snapshot clearly supports the claim, with a usable locator (for example PMID/DOI plus abstract, page or paragraph) | Not that the report or the delivery was reviewed as a whole |
| Unsupported (`CONTRADICTED`) | The evidence clearly conflicts with the claim, or the claim is over-broad | Not that the author fabricated it, and it says nothing about claims nobody checked |
| Unverifiable (`INCONCLUSIVE`) | Full text or more context is needed, or the source was unavailable (identity unresolved, provider down, timeout, access denied) | **Not** that the claim is false. A provider failure is a limit on verification, not evidence of fabrication |
| Not checked (`notChecked`) | This review did not run that check, and the record names the reason | It must never be read as a pass. A Quick review checks citation format and provenance only; it never reads a source to decide support |

`INCONCLUSIVE` keeps its reason and the affected claim or citation; `notChecked` keeps the check's name and its reason. Both appear in the saved review record and in the main Agent's feedback; neither is collapsed into "passed".

## Extension paths

- [Connect custom MCP servers](../advanced-setup/configure-custom-mcp.md)
- [Import and manage Skills](../advanced-setup/configure-skills.md)
- [Create and use custom Specialists](../advanced-setup/configure-specialists.md)

`assessment-screener` → `assessment-screening` is an intentional role-to-methodology mapping. The stable Specialist ID `builtin-assessment-screener` is retained; `pnpm skills:check` validates this exception and all other bundled mappings.
