# Weight-level model RSI spike

This runnable spike tests one self-improvement cycle: a fixed base model answers
GSM8K questions, its **own correct completions** become supervised examples,
a LoRA adapter is trained, and the adapter is accepted only when validation
accuracy improves. Both base and selected model are evaluated on untouched
GSM8K test questions. No gold reasoning or answers enter training inputs.

This is a developer experiment, not a `/evolve-design` capability or a claim
that the model improves reliably. The public GSM8K benchmark may already occur
in a base model's pretraining data; results establish plumbing, not novelty.

## Run in WSL with a CUDA GPU

```bash
cd examples/model-rsi
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
python -m unittest test_demo.py
python demo.py --output run-01
```

`results.json` records base and adapter validation accuracy, whether the
adapter was accepted, and base and selected test accuracy. `adapter/` exists
only after validation improvement. The first run downloads the model and
dataset. `--collect`, `--validation`, `--test`, and `--steps` reduce or increase
cost. Keep the test split sealed until the adapter decision. Do not rerun and
select the best test result.

## ScienceDiscovery integration path

ScienceDiscovery already provides project/session orchestration, execution
provenance, artifact versions, and an artifact evolution sidecar. Model RSI
needs a separate run type because the current `/evolve-design` scores Python
or text candidates and does not train model weights. The minimum product
contract should record:

1. Immutable base model revision, dataset revision and split IDs, seed,
   trainer image and hyperparameters, and train/validation/test hashes.
2. Generation traces with answer, tool calls, token count and evaluator result.
3. A candidate adapter version with parent model/adapter reference, training
   examples and checkpoint hash. Store large checkpoints in an external
   artifact store, with a content hash in ScienceDiscovery's artifact record.
4. A promotion decision based only on validation metrics, then one sealed test
   evaluation. Keep failed adapters and scores for audit; never overwrite a
   running model reference.

Phase 1 is text-only supervised self-training, as this script demonstrates.
Phase 2 uses a tool-call task with recorded tool schemas, arguments and
observations. Execute tools in the existing sandbox, score both task success
and valid tool use, and train on successful model-generated trajectories.
Tool outputs must be treated as data rather than instructions. A concrete next
benchmark is a small SWE-bench Lite subset, but its container cost and
repository setup make it unsuitable for the first smoke run. The adapter
trainer, evaluator and inference endpoint should run outside the existing
`services/evolve` process; a control-plane run links their immutable results.

Production integration still requires GPU job scheduling, checkpoint storage,
model registration and promotion APIs, and a user journey that exercises them.
