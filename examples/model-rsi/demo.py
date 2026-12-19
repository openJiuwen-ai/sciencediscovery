"""Small, reproducible weight-level RSI experiment on GSM8K.

The model learns only from its own correct completions. The benchmark test split
is used once, after the adapter has been selected on validation data.
"""

import argparse
import json
import random
import re
from decimal import Decimal
from pathlib import Path


def final_answer(text):
    match = re.search(r"FINAL:\s*(-?\d[\d,]*(?:\.\d+)?)", text)
    return match.group(1).replace(",", "") if match else None


def gold_answer(text):
    match = re.search(r"####\s*(-?\d[\d,]*(?:\.\d+)?)", text)
    if not match:
        raise ValueError("GSM8K answer has no numeric final result")
    return match.group(1).replace(",", "")


def prompt(tokenizer, question):
    messages = [
        {"role": "system", "content": "Solve the math problem. End with FINAL: <number>."},
        {"role": "user", "content": question},
    ]
    return tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)


def generate(model, tokenizer, rows, max_new_tokens):
    import torch

    results = []
    model.eval()
    for row in rows:
        prefix = prompt(tokenizer, row["question"])
        tokens = tokenizer(prefix, return_tensors="pt").to(model.device)
        with torch.no_grad():
            output = model.generate(**tokens, max_new_tokens=max_new_tokens,
                                    do_sample=False, pad_token_id=tokenizer.eos_token_id)
        completion = tokenizer.decode(output[0][tokens.input_ids.shape[-1]:], skip_special_tokens=True)
        results.append({"question": row["question"], "completion": completion,
                        "predicted": final_answer(completion), "gold": gold_answer(row["answer"])})
    return results


def accuracy(results):
    return sum(row["predicted"] is not None and
               Decimal(row["predicted"]) == Decimal(row["gold"])
               for row in results) / len(results)


def train_adapter(model, tokenizer, selected, args):
    import torch
    from peft import LoraConfig, get_peft_model
    from transformers import Trainer, TrainingArguments

    model = get_peft_model(model, LoraConfig(r=8, lora_alpha=16, lora_dropout=0,
                                             target_modules="all-linear", task_type="CAUSAL_LM"))
    examples = []
    for row in selected:
        prefix = tokenizer(prompt(tokenizer, row["question"]), add_special_tokens=False).input_ids
        suffix = tokenizer(row["completion"] + tokenizer.eos_token, add_special_tokens=False).input_ids
        ids = (prefix + suffix)[:args.max_length]
        labels = ([-100] * len(prefix) + suffix)[:args.max_length]
        if any(label != -100 for label in labels):
            examples.append({"input_ids": ids, "labels": labels})

    def collate(batch):
        length = max(len(item["input_ids"]) for item in batch)
        return {
            "input_ids": torch.tensor([item["input_ids"] + [tokenizer.pad_token_id] * (length - len(item["input_ids"])) for item in batch]),
            "attention_mask": torch.tensor([[1] * len(item["input_ids"]) + [0] * (length - len(item["input_ids"])) for item in batch]),
            "labels": torch.tensor([item["labels"] + [-100] * (length - len(item["labels"])) for item in batch]),
        }

    trainer = Trainer(model=model, args=TrainingArguments(output_dir=str(args.output / "trainer"),
                      max_steps=args.steps, per_device_train_batch_size=1,
                      gradient_accumulation_steps=4, learning_rate=2e-4,
                      report_to="none", save_strategy="no", logging_steps=1),
                      train_dataset=examples, data_collator=collate)
    trainer.train()
    return model


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", default="Qwen/Qwen2.5-0.5B-Instruct")
    parser.add_argument("--output", type=Path, default=Path("model-rsi-run"))
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--collect", type=int, default=100)
    parser.add_argument("--validation", type=int, default=40)
    parser.add_argument("--test", type=int, default=40)
    parser.add_argument("--steps", type=int, default=20)
    parser.add_argument("--max-new-tokens", type=int, default=192)
    parser.add_argument("--max-length", type=int, default=768)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    random.seed(args.seed)

    from datasets import load_dataset
    from transformers import AutoModelForCausalLM, AutoTokenizer

    dataset = load_dataset("openai/gsm8k", "main")
    train = dataset["train"].shuffle(seed=args.seed)
    test = dataset["test"].shuffle(seed=args.seed)
    collect = train.select(range(args.collect))
    validation = train.select(range(args.collect, args.collect + args.validation))
    held_out = test.select(range(args.test))
    tokenizer = AutoTokenizer.from_pretrained(args.model)
    tokenizer.pad_token = tokenizer.eos_token
    model = AutoModelForCausalLM.from_pretrained(args.model, device_map="auto")

    collected = generate(model, tokenizer, collect, args.max_new_tokens)
    baseline_validation = generate(model, tokenizer, validation, args.max_new_tokens)
    selected = [row for row in collected if row["predicted"] == row["gold"]]
    if not selected:
        raise RuntimeError("No correct self-generated examples; increase --collect")
    model = train_adapter(model, tokenizer, selected, args)
    adapted_validation = generate(model, tokenizer, validation, args.max_new_tokens)
    accepted = accuracy(adapted_validation) > accuracy(baseline_validation)
    if accepted:
        model.save_pretrained(args.output / "adapter")
    model.disable_adapter_layers()
    baseline_test = generate(model, tokenizer, held_out, args.max_new_tokens)
    if accepted:
        model.enable_adapter_layers()
    final_test = generate(model, tokenizer, held_out, args.max_new_tokens) if accepted else baseline_test
    result = {"model": args.model, "seed": args.seed, "selected": len(selected),
              "baseline_validation": accuracy(baseline_validation),
              "adapted_validation": accuracy(adapted_validation),
              "accepted": accepted, "baseline_test": accuracy(baseline_test),
              "final_test": accuracy(final_test),
              "test_model": "adapter" if accepted else "base"}
    (args.output / "results.json").write_text(json.dumps(result, indent=2) + "\n")
    (args.output / "test_predictions.json").write_text(json.dumps(final_test, indent=2) + "\n")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
