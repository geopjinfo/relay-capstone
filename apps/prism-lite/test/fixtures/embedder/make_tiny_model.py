"""Writes the tiny embedder fixture the REQ-525 tests run on.

The model has MiniLM's inputs and output (input_ids, attention_mask, token_type_ids ->
last_hidden_state) but an 8-wide hidden state and a 44-token vocab, so the real ONNX runtime runs
it in the unit suite in milliseconds. golden.json holds token ids and pooled vectors computed here
with numpy and a separate tokenizer, so the TypeScript tokenizer and pooling are checked against
code they don't share.

Run from the repo root, with onnx 1.23.2 and numpy:
    python apps/prism-lite/test/fixtures/embedder/make_tiny_model.py
    pnpm exec prettier --write apps/prism-lite/test/fixtures/embedder/golden.json
"""

import json
import os
import unicodedata

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper

HERE = os.path.dirname(os.path.abspath(__file__))
HIDDEN = 8
MAX_TOKENS = 16

VOCAB = [
    "[PAD]", "[UNK]", "[CLS]", "[SEP]", "[MASK]",
    "the", "a", "my", "is", "i", "to", "where", "want", "cancel", "refund", "order", "ship",
    "late", "hello", "world", "cafe", "help", "please", "un", "##s", "##ing", "##ped", "##able",
    "##hel", "##p", "!", ",", ".", "?", "'", "-", "1", "2", "##3", "中", "文", "x", "##x", "##y",
]

SENTENCES = [
    "Hello, world!",
    "Where is my order?",
    "I want to cancel my orders, please.",
    "Café shipping is LATE!!",
    "unhelpable refund-ship",
    "Order 123 中文 xxy zzz",
    "  \t  ",
    "the the the the the the the the the the the the the the the the the the",
]


def is_punct(ch):
    cp = ord(ch)
    if 33 <= cp <= 47 or 58 <= cp <= 64 or 91 <= cp <= 96 or 123 <= cp <= 126:
        return True
    return unicodedata.category(ch).startswith("P")


def is_cjk(cp):
    return (
        0x4E00 <= cp <= 0x9FFF or 0x3400 <= cp <= 0x4DBF or 0x20000 <= cp <= 0x2A6DF
        or 0x2A700 <= cp <= 0x2B73F or 0x2B740 <= cp <= 0x2B81F or 0x2B820 <= cp <= 0x2CEAF
        or 0xF900 <= cp <= 0xFAFF or 0x2F800 <= cp <= 0x2FA1F
    )


def basic_tokens(text):
    cleaned = []
    for ch in text:
        cp = ord(ch)
        if cp == 0 or cp == 0xFFFD or (unicodedata.category(ch).startswith("C") and ch not in "\t\n\r"):
            continue
        if ch in " \t\n\r" or unicodedata.category(ch) in ("Zs", "Zl", "Zp"):
            cleaned.append(" ")
        elif is_cjk(cp):
            cleaned.append(f" {ch} ")
        else:
            cleaned.append(ch)
    words = []
    for word in "".join(cleaned).split():
        word = unicodedata.normalize("NFD", "".join(c.lower() for c in word))
        word = "".join(c for c in word if unicodedata.category(c) != "Mn")
        current = ""
        for ch in word:
            if is_punct(ch):
                if current:
                    words.append(current)
                words.append(ch)
                current = ""
            else:
                current += ch
        if current:
            words.append(current)
    return words


def wordpiece(word, vocab):
    if len(word) > 100:
        return ["[UNK]"]
    pieces, start = [], 0
    while start < len(word):
        end, found = len(word), None
        while start < end:
            piece = word[start:end] if start == 0 else "##" + word[start:end]
            if piece in vocab:
                found = piece
                break
            end -= 1
        if found is None:
            return ["[UNK]"]
        pieces.append(found)
        start = end
    return pieces


def encode(text, vocab):
    tokens = [p for w in basic_tokens(text) for p in wordpiece(w, vocab)]
    tokens = ["[CLS]"] + tokens[: MAX_TOKENS - 2] + ["[SEP]"]
    return [vocab[t] for t in tokens]


def main():
    vocab = {t: i for i, t in enumerate(VOCAB)}
    rng = np.random.default_rng(525)
    words = rng.normal(0, 1, (len(VOCAB), HIDDEN)).astype(np.float32)
    types = rng.normal(0, 0.1, (2, HIDDEN)).astype(np.float32)
    mix = rng.normal(0, 0.5, (HIDDEN, HIDDEN)).astype(np.float32)

    seq = ["batch", "sequence"]
    graph = helper.make_graph(
        [
            helper.make_node("Gather", ["words", "input_ids"], ["w"]),
            helper.make_node("Gather", ["types", "token_type_ids"], ["t"]),
            helper.make_node("Add", ["w", "t"], ["wt"]),
            helper.make_node("MatMul", ["wt", "mix"], ["m"]),
            helper.make_node("Tanh", ["m"], ["h"]),
            helper.make_node("Cast", ["attention_mask"], ["mask_f"], to=TensorProto.FLOAT),
            helper.make_node("Unsqueeze", ["mask_f", "last_axis"], ["mask3"]),
            helper.make_node("Mul", ["h", "mask3"], ["last_hidden_state"]),
        ],
        "tiny_bert",
        [
            helper.make_tensor_value_info("input_ids", TensorProto.INT64, seq),
            helper.make_tensor_value_info("attention_mask", TensorProto.INT64, seq),
            helper.make_tensor_value_info("token_type_ids", TensorProto.INT64, seq),
        ],
        [helper.make_tensor_value_info("last_hidden_state", TensorProto.FLOAT, seq + [HIDDEN])],
        [
            numpy_helper.from_array(words, "words"),
            numpy_helper.from_array(types, "types"),
            numpy_helper.from_array(mix, "mix"),
            numpy_helper.from_array(np.array([-1], dtype=np.int64), "last_axis"),
        ],
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)], ir_version=8)
    model.producer_name = "relay-fixture"
    onnx.checker.check_model(model)
    onnx.save(model, os.path.join(HERE, "tiny-bert.onnx"))
    with open(os.path.join(HERE, "vocab.txt"), "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(VOCAB) + "\n")

    golden = []
    for text in SENTENCES:
        ids = encode(text, vocab)
        h = np.tanh((words[ids] + types[0]) @ mix)
        pooled = h.mean(axis=0)
        vector = pooled / max(np.linalg.norm(pooled), 1e-12)
        golden.append({"text": text, "ids": ids, "vector": [round(float(v), 7) for v in vector]})
    with open(os.path.join(HERE, "golden.json"), "w", encoding="utf-8", newline="\n") as f:
        json.dump({"maxTokens": MAX_TOKENS, "hidden": HIDDEN, "cases": golden}, f, indent=2, ensure_ascii=False)
        f.write("\n")


if __name__ == "__main__":
    main()
