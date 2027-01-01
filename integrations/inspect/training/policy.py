"""The model process: a frozen local model, a small adapter on it and a choice of four names.

train_repair.py and evaluate_repair.py start it. It reads one JSON object per line and answers each with one. It gets
observations and advantages, never an exercise, its seed or a token. Needs the packages of requirements-cpu.lock.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import resource
import sys
from pathlib import Path

os.environ["HF_HUB_OFFLINE"] = os.environ["TRANSFORMERS_OFFLINE"] = "1"

import peft  # noqa: E402
import torch  # noqa: E402
import transformers  # noqa: E402
import safetensors.torch  # noqa: E402

# -I leaves the folder of this file off the search path.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from protocol import PROTOCOL, most_probable, record_file  # noqa: E402

SYSTEM = "You choose the repair of a deployment. Answer with the name of one repair."


def verified_directory(wanted: dict) -> tuple[Path, str]:
    """The model directory of a manifest, only when it holds exactly the named files with the named hashes."""
    directory = Path(wanted["directory"])
    found = sorted(each.name for each in directory.iterdir())
    if found != sorted(wanted["files"]):
        raise ValueError(f"the model directory does not hold the files of the manifest: {found}")
    for name, digest in wanted["files"].items():
        # A link would let the hashes pass for files that lie elsewhere.
        if (directory / name).is_symlink() or not (directory / name).is_file():
            raise ValueError(f"{name} is not a regular file: copy the files themselves into a folder of their own, for example with cp -L")
        with open(directory / name, "rb") as file:
            if hashlib.file_digest(file, "sha256").hexdigest() != digest:
                raise ValueError(f"{name} does not have the hash of the manifest")
    return directory, wanted["revision"]


def digest(tensors) -> str:
    total = hashlib.sha256()
    for name, tensor in sorted(tensors):
        total.update(name.encode())
        total.update(tensor.detach().contiguous().numpy().tobytes())
    return total.hexdigest()


class Policy:
    def __init__(self, manifest: dict, seed: int, adapter: Path | None = None):
        directory, self.revision = verified_directory(manifest)
        torch.manual_seed(seed)
        torch.use_deterministic_algorithms(True)
        local = {"local_files_only": True, "trust_remote_code": False}
        self.tokenizer = transformers.AutoTokenizer.from_pretrained(directory, **local)
        base = transformers.AutoModelForCausalLM.from_pretrained(directory, dtype=torch.float32, use_safetensors=True, **local)
        self.answers = []
        for name in PROTOCOL["answers"]:
            tokens = self.tokenizer.encode(name, add_special_tokens=False)
            if len(tokens) != 1 or tokens[0] == self.tokenizer.unk_token_id:
                raise ValueError(f"{name} is not a single token")
            self.answers.append(tokens[0])
        if len(set(self.answers)) != len(self.answers):
            raise ValueError("the answers do not have different tokens")
        layers = base.config.num_hidden_layers
        targets = [f"model.layers.{layer}.self_attn.{each}" for layer in range(layers) for each in PROTOCOL["targets"]]
        self.model = peft.get_peft_model(base, peft.LoraConfig(r=PROTOCOL["rank"], lora_alpha=PROTOCOL["alpha"], lora_dropout=0.0, target_modules=targets, bias="none"))
        if adapter:
            with record_file(adapter, "rb") as file:
                weights = safetensors.torch.load(file.read())
            loaded = peft.set_peft_model_state_dict(self.model, weights)
            if loaded.unexpected_keys or set(weights) != set(peft.get_peft_model_state_dict(self.model)):
                raise ValueError("the adapter does not fit the model")
        self.model.eval()
        self.trainable = [each for each in self.model.parameters() if each.requires_grad]
        self.optimizer = torch.optim.AdamW(self.trainable, lr=PROTOCOL["learningRate"], weight_decay=0.0)
        self.generator = torch.Generator().manual_seed(seed)
        self.pending: dict = {}
        self.steps = 0

    def adapter_sha256(self) -> str:
        return digest(peft.get_peft_model_state_dict(self.model).items())

    def base_sha256(self) -> str:
        return digest((name, each) for name, each in self.model.named_parameters() if "lora_" not in name)

    def tokens(self, observation: str) -> torch.Tensor:
        if self.tokenizer.chat_template:
            messages = [{"role": "system", "content": SYSTEM}, {"role": "user", "content": observation}]
            found = self.tokenizer.apply_chat_template(messages, add_generation_prompt=True, return_dict=True, return_tensors="pt")["input_ids"]
        else:
            found = self.tokenizer(f"{SYSTEM}\n{observation}\n", return_tensors="pt")["input_ids"]
        if found.shape[1] > PROTOCOL["maxTokens"]:
            raise ValueError(f"the observation has {found.shape[1]} tokens, more than {PROTOCOL['maxTokens']}")
        return found

    def decide(self, id: str, observation: str, greedy: bool) -> dict:
        """One of four names, from the logits of those four tokens alone. No text is generated."""
        tokens = self.tokens(observation)
        with torch.set_grad_enabled(not greedy):
            logits = self.model(input_ids=tokens, use_cache=False, logits_to_keep=1).logits[0, -1, self.answers]
            log_probabilities = torch.log_softmax(logits, dim=0)
        probabilities = log_probabilities.detach().exp()
        chosen = most_probable(probabilities.tolist()) if greedy else int(torch.multinomial(probabilities, 1, generator=self.generator))
        if not greedy:
            self.pending[id] = (log_probabilities[chosen], -(log_probabilities.exp() * log_probabilities).sum())
        return {"action": PROTOCOL["answers"][chosen], "probabilities": probabilities.tolist()}

    def update(self, advantages: dict) -> dict:
        """One REINFORCE step with an entropy bonus on the named decisions. One that is not named, so one without a reward, is dropped."""
        if not advantages:
            self.pending.clear()
            return {"step": self.steps}
        before = self.adapter_sha256()
        chosen = [self.pending[id] for id in advantages]
        entropy = torch.stack([each for _, each in chosen])
        used = {id: float(log_probability.exp()) for id, (log_probability, _) in zip(advantages, chosen)}
        gains = torch.stack([advantage * log_probability for advantage, (log_probability, _) in zip(advantages.values(), chosen)])
        loss = -(gains + PROTOCOL["entropy"] * entropy).mean()
        self.pending.clear()
        self.optimizer.zero_grad()
        loss.backward()
        norm = float(torch.nn.utils.clip_grad_norm_(self.trainable, PROTOCOL["gradientLimit"], error_if_nonfinite=True))
        self.optimizer.step()
        self.steps += 1
        after = self.adapter_sha256()
        return {"step": self.steps, "loss": loss.item(), "entropy": entropy.mean().item(), "gradientNorm": norm, "adapterSha256": after, "changed": after != before,
                "probabilities": used}

    def save(self, path: str) -> dict:
        weights = {name: each.detach().contiguous() for name, each in peft.get_peft_model_state_dict(self.model).items()}
        with record_file(Path(path), "wb") as file:
            file.write(safetensors.torch.save(weights))
        return {"adapterSha256": self.adapter_sha256(), "baseSha256": self.base_sha256(),
                "peakRssKb": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss}

    def ready(self) -> dict:
        return {"revision": self.revision, "answers": dict(zip(PROTOCOL["answers"], self.answers)), "adapterSha256": self.adapter_sha256(),
                "baseSha256": self.base_sha256(), "parameters": sum(each.numel() for each in self.model.parameters()),
                "trainable": sum(each.numel() for each in self.trainable), "threads": torch.get_num_threads(),
                "versions": {"torch": torch.__version__, "transformers": transformers.__version__, "peft": peft.__version__}}


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=json.loads, required=True, help="the manifest as JSON, the one of the plan")
    parser.add_argument("--seed", type=int, required=True)
    parser.add_argument("--threads", type=int, required=True)
    parser.add_argument("--adapter", type=Path)
    args = parser.parse_args(argv)
    # The pipe carries answers only, whatever a library prints.
    replies, sys.stdout = sys.stdout, sys.stderr

    request = None

    def answer(reply: dict) -> None:
        # Each answer names its request, so that a late one is never taken for the next.
        print(json.dumps(reply if request is None else {**reply, "request": request}), file=replies, flush=True)

    try:
        torch.set_num_threads(args.threads)
        policy = Policy(args.manifest, args.seed, args.adapter)
        answer(policy.ready())
        for line in sys.stdin:
            message = json.loads(line)
            request, operation = message.pop("request"), message.pop("op")
            answer({"decide": policy.decide, "update": policy.update, "save": policy.save}[operation](**message))
    except Exception as error:  # noqa: BLE001 - the controller records the cause and ends the run
        answer({"error": f"{type(error).__name__}: {str(error)[:600]}"})
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
