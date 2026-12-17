"""A minimal BGE embedding service for ScienceDiscovery's case recall (T11).

Reads a local BGE ONNX model and answers `POST /embed {"texts": [...], "model": ...}`
with `{"embeddings": [[...]]}`. Deliberately small: no framework, no auth beyond the
shared token, no batching policy beyond what a single request needs, because the
caller already bounds its own latency and degrades to keywords.

BGE expects a query instruction for retrieval. It is applied only to queries, not
to documents, which is what the model card specifies; applying it to both would
make the two sides of the comparison disagree.
"""

import argparse
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

QUERY_INSTRUCTION = "Represent this sentence for searching relevant passages: "


class Encoder:
    def __init__(self, model_dir: str, max_length: int = 256) -> None:
        self.tokenizer = Tokenizer.from_file(os.path.join(model_dir, "tokenizer.json"))
        self.tokenizer.enable_truncation(max_length=max_length)
        self.tokenizer.enable_padding(pad_id=0, pad_token="[PAD]")
        options = ort.SessionOptions()
        options.intra_op_num_threads = 4
        self.session = ort.InferenceSession(
            os.path.join(model_dir, "model_optimized.onnx"),
            sess_options=options,
            providers=["CPUExecutionProvider"],
        )
        self.inputs = {item.name for item in self.session.get_inputs()}
        self.lock = threading.Lock()

    def encode(self, texts: list[str]) -> list[list[float]]:
        if not texts:
            return []
        encoded = self.tokenizer.encode_batch(texts)
        ids = np.asarray([item.ids for item in encoded], dtype=np.int64)
        mask = np.asarray([item.attention_mask for item in encoded], dtype=np.int64)
        feed = {"input_ids": ids, "attention_mask": mask}
        if "token_type_ids" in self.inputs:
            feed["token_type_ids"] = np.zeros_like(ids)
        with self.lock:
            outputs = self.session.run(None, feed)
        hidden = outputs[0]
        # Mean pooling over the mask, then L2 normalisation: what BGE is trained for.
        weights = mask[..., None].astype(np.float32)
        pooled = (hidden * weights).sum(axis=1) / np.clip(weights.sum(axis=1), 1e-9, None)
        norms = np.linalg.norm(pooled, axis=1, keepdims=True)
        return (pooled / np.clip(norms, 1e-9, None)).astype(np.float32).tolist()


def make_handler(encoder: Encoder, model_name: str, token: str | None):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):  # keep the service quiet under load
            pass

        def _json(self, status: int, payload: dict) -> None:
            body = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):  # noqa: N802 - http.server's spelling
            if self.path.rstrip("/") in ("/health", ""):
                self._json(200, {"status": "ok", "model": model_name})
            else:
                self._json(404, {"error": "not found"})

        def do_POST(self):  # noqa: N802
            if token and self.headers.get("x-internal-token") != token:
                self._json(401, {"error": "unauthorized"})
                return
            if self.path.rstrip("/") != "/embed":
                self._json(404, {"error": "not found"})
                return
            length = int(self.headers.get("content-length") or 0)
            try:
                body = json.loads(self.rfile.read(length) or b"{}")
            except json.JSONDecodeError:
                self._json(400, {"error": "invalid json"})
                return
            texts = body.get("texts")
            if not isinstance(texts, list) or not all(isinstance(item, str) for item in texts):
                self._json(400, {"error": "texts must be a list of strings"})
                return
            if body.get("model") not in (None, model_name):
                # A caller expecting another model would compare incomparable vectors.
                self._json(409, {"error": f"this service serves {model_name}"})
                return
            try:
                embeddings = encoder.encode(texts)
            except Exception as error:  # noqa: BLE001 - report, never crash the server
                self._json(500, {"error": str(error)})
                return
            self._json(200, {"model": model_name, "dimension": len(embeddings[0]) if embeddings else 0,
                             "embeddings": embeddings})

    return Handler


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--model-name", default="bge-small-en-v1.5")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=18080)
    parser.add_argument("--token", default=os.environ.get("SCIENCE_AGENT_CASE_SEMANTIC_TOKEN"))
    args = parser.parse_args()

    encoder = Encoder(args.model_dir)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(encoder, args.model_name, args.token))
    print(f"embedding service on {args.host}:{args.port} serving {args.model_name}", flush=True)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
