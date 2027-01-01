"""The model process on a tiny model made here. Needs the packages of requirements-cpu.lock.

    python -B -m unittest discover -s training/tests
"""

import asyncio
import hashlib
import importlib.util
import json
import pickle
import socket
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

HAVE_TORCH = all(importlib.util.find_spec(name) for name in ("torch", "transformers", "peft"))
if HAVE_TORCH:
    import policy
    from protocol import PROTOCOL
    import tokenizers
    import torch
    import transformers
    from train_repair import Policy, PolicyError, policy_command

OBSERVATION = "public Enabled subnet key none owner"


def tiny_model(folder: Path, without: str = "") -> dict:
    """A random small model with a word tokenizer, saved as a real one. Gives its manifest."""
    words = ["[UNK]", *dict.fromkeys(f"{policy.SYSTEM} {OBSERVATION}".replace(".", " .").split()), "."]
    words = [word for word in words if word != without]
    tokenizer = tokenizers.Tokenizer(tokenizers.models.WordLevel({word: number for number, word in enumerate(words)}, unk_token="[UNK]"))
    tokenizer.pre_tokenizer = tokenizers.pre_tokenizers.Whitespace()
    model = folder / "model"
    transformers.PreTrainedTokenizerFast(tokenizer_object=tokenizer, unk_token="[UNK]").save_pretrained(model)
    torch.manual_seed(1)
    transformers.LlamaForCausalLM(transformers.LlamaConfig(
        vocab_size=len(words), hidden_size=32, intermediate_size=64, num_hidden_layers=3, num_attention_heads=4, num_key_value_heads=2,
        tie_word_embeddings=True)).save_pretrained(model)
    return {"directory": str(model), "revision": "test", "files": {
        each.name: hashlib.sha256(each.read_bytes()).hexdigest() for each in model.iterdir()}}


@unittest.skipUnless(HAVE_TORCH, "torch, transformers and peft are not installed: see docs/evaluation/repair-training.md")
class PolicyTest(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        # Nothing here may reach a network.
        self.enterContext(mock.patch.object(socket.socket, "connect", side_effect=AssertionError("a connection was tried")))
        self.manifest = tiny_model(self.folder)

    def test_a_batch_without_a_reward_keeps_no_decision_and_changes_nothing(self):
        made = policy.Policy(self.manifest, 0)
        before = made.adapter_sha256()
        made.decide("0", OBSERVATION, greedy=False)
        self.assertEqual(made.update({}), {"step": 0})
        self.assertEqual((made.pending, made.adapter_sha256()), ({}, before))

    def test_nonzero_reward_updates_adapter_only(self):
        made = policy.Policy(self.manifest, 0)
        base, frozen = made.base_sha256(), [each.clone() for each in made.model.parameters() if not each.requires_grad]
        targets = {name.split(".lora_")[0].removeprefix("base_model.model.") for name, each in made.model.named_parameters() if each.requires_grad}
        self.assertEqual(targets, {f"model.layers.{layer}.self_attn.{each}" for layer in (0, 1, 2) for each in ("q_proj", "v_proj")})
        decided = made.decide("0", OBSERVATION, greedy=False)
        result = made.update({"0": 1.0})
        # The update says which probability it used: the one of the sampled answer.
        self.assertAlmostEqual(result["probabilities"]["0"], decided["probabilities"][PROTOCOL["answers"].index(decided["action"])], places=6)
        self.assertTrue(result["changed"])
        self.assertGreater(result["gradientNorm"], 0)
        self.assertEqual(list(result["probabilities"]), ["0"])
        self.assertEqual(made.base_sha256(), base)
        self.assertTrue(all(map(torch.equal, frozen, (each for each in made.model.parameters() if not each.requires_grad))))

    def test_the_entropy_bonus_alone_spreads_the_choice(self):
        made = policy.Policy(self.manifest, 0)
        def entropy():
            probabilities = torch.tensor(made.decide("0", OBSERVATION, greedy=True)["probabilities"])
            return float(-(probabilities * probabilities.log()).sum())

        # Train towards one answer first, so that there is something to spread.
        for _ in range(3):
            made.decide("0", OBSERVATION, greedy=False)
            made.update({"0": 5.0})
        before = entropy()
        made.optimizer = torch.optim.SGD(made.trainable, lr=0.01)
        made.decide("0", OBSERVATION, greedy=False)
        result = made.update({"0": 0.0})
        self.assertTrue(result["changed"])
        self.assertAlmostEqual(result["loss"], -0.2 * result["entropy"], places=5)
        self.assertGreater(entropy(), before)

    def test_a_model_without_a_token_for_a_name_is_refused(self):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        with self.assertRaisesRegex(ValueError, "owner is not a single token"):
            policy.Policy(tiny_model(folder, without="owner"), 0)

    def test_a_decision_without_a_reward_does_not_enter_the_update(self):
        both, one = policy.Policy(self.manifest, 0), policy.Policy(self.manifest, 0)
        for made, ids in ((both, ("0", "1")), (one, ("0",))):
            for id in ids:
                made.decide(id, OBSERVATION, greedy=False)
        self.assertEqual(both.update({"0": 1.0})["adapterSha256"], one.update({"0": 1.0})["adapterSha256"])
        self.assertEqual(both.pending, {})
        with self.assertRaises(KeyError):
            both.update({"1": 1.0})
        # A greedy decision is never trained on.
        both.decide("2", OBSERVATION, greedy=True)
        self.assertEqual(both.pending, {})

    def test_a_saved_adapter_gives_the_same_decisions(self):
        made = policy.Policy(self.manifest, 0)
        initial = made.decide("0", OBSERVATION, greedy=True)["probabilities"]
        # A new adapter changes no output, so the untrained arm is the base model whatever the seed.
        self.assertEqual(policy.Policy(self.manifest, 7).decide("0", OBSERVATION, greedy=True)["probabilities"], initial)
        for number in range(3):
            made.decide(str(number), OBSERVATION, greedy=False)
            made.update({str(number): 5.0})
        trained = made.decide("0", OBSERVATION, greedy=True)
        self.assertNotEqual(trained["probabilities"], initial)
        saved = made.save(str(self.folder / "adapter.safetensors"))
        self.assertEqual(sorted(trained), ["action", "probabilities"])
        (self.folder / "link.safetensors").symlink_to(self.folder / "adapter.safetensors")
        before = (self.folder / "adapter.safetensors").read_bytes()
        with self.assertRaises((OSError, ValueError)):
            made.save(str(self.folder / "link.safetensors"))
        self.assertEqual((self.folder / "adapter.safetensors").read_bytes(), before)
        with self.assertRaises((OSError, ValueError)):
            policy.Policy(self.manifest, 0, self.folder / "link.safetensors")
        loaded = policy.Policy(self.manifest, 0, self.folder / "adapter.safetensors")
        self.assertEqual(loaded.adapter_sha256(), saved["adapterSha256"])
        self.assertEqual(loaded.decide("0", OBSERVATION, greedy=True), trained)

    def test_a_seed_repeats_sampling_and_initial_weights(self):
        def run(seed):
            made = policy.Policy(self.manifest, seed)
            actions = [made.decide(str(number), OBSERVATION, greedy=False)["action"] for number in range(20)]
            return actions, made.adapter_sha256()

        self.assertEqual(run(0), run(0))
        self.assertNotEqual(run(0), run(1))

    def test_a_model_other_than_the_manifest_names_is_refused(self):
        (self.folder / "model" / "extra.py").write_text("", "utf-8")
        with self.assertRaisesRegex(ValueError, "files of the manifest"):
            policy.Policy(self.manifest, 0)
        (self.folder / "model" / "extra.py").unlink()
        with open(self.folder / "model" / "config.json", "a", encoding="utf-8") as file:
            file.write(" ")
        with self.assertRaisesRegex(ValueError, "config.json does not have the hash"):
            policy.Policy(self.manifest, 0)
        # A name that leaves the model directory is never opened.
        with self.assertRaisesRegex(ValueError, "files of the manifest"):
            policy.Policy({**self.manifest, "files": {**self.manifest["files"], "../model-manifest.json": ""}}, 0)

    def test_a_model_file_that_is_a_link_or_no_file_is_refused(self):
        model, outside = Path(self.manifest["directory"]), self.folder / "config.json"
        (model / "config.json").rename(outside)
        (model / "config.json").symlink_to(outside)
        with self.assertRaisesRegex(ValueError, "config.json is not a regular file: copy the files themselves"):
            policy.Policy(self.manifest, 0)
        (model / "config.json").unlink()
        (model / "config.json").mkdir()
        with self.assertRaisesRegex(ValueError, "config.json is not a regular file"):
            policy.Policy(self.manifest, 0)

    def test_no_code_runs_from_a_model_file(self):
        model, marker = Path(self.manifest["directory"]), self.folder / "ran"

        def listed():
            return {**self.manifest, "files": {each.name: hashlib.sha256(each.read_bytes()).hexdigest() for each in model.iterdir()}}

        config = json.loads((model / "config.json").read_text("utf-8"))
        (model / "config.json").write_text(json.dumps({**config, "auto_map": {"AutoConfig": "own.Own", "AutoModelForCausalLM": "own.Own"}}), "utf-8")
        (model / "own.py").write_text(f"open({str(marker)!r}, 'w')", "utf-8")
        policy.Policy(listed(), 0)
        self.assertFalse(marker.exists())

        class Payload:
            def __reduce__(self):
                return (Path.touch, (marker,))

        (model / "model.safetensors").unlink()
        (model / "pytorch_model.bin").write_bytes(pickle.dumps(Payload()))
        with self.assertRaises(OSError):
            policy.Policy(listed(), 0)
        self.assertFalse(marker.exists())

    def test_a_long_observation_is_refused(self):
        with self.assertRaisesRegex(ValueError, "more than 384"):
            policy.Policy(self.manifest, 0).decide("0", "subnet " * 400, greedy=True)


@unittest.skipUnless(HAVE_TORCH, "torch, transformers and peft are not installed: see docs/evaluation/repair-training.md")
class PipeTest(unittest.TestCase):
    def test_the_controller_talks_to_the_model_process(self):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        manifest = tiny_model(folder)

        async def talk():
            process = Policy(policy_command({"manifest": manifest}, 0), folder / "policy.log")
            try:
                ready = await process.start()
                decided = await process.ask({"op": "decide", "id": "0", "observation": OBSERVATION, "greedy": False})
                updated = await process.ask({"op": "update", "advantages": {"0": 1.0}})
                saved = await process.ask({"op": "save", "path": str(folder / "adapter.safetensors")})
                with self.assertRaisesRegex(PolicyError, "KeyError"):
                    await process.ask({"op": "update", "advantages": {"9": 1.0}})
                return ready, decided, updated, saved
            finally:
                await process.close()

        ready, decided, updated, saved = asyncio.run(talk())
        self.assertIn(decided["action"], ("public", "key", "none", "owner"))
        self.assertNotEqual(ready["adapterSha256"], updated["adapterSha256"])
        self.assertEqual((saved["adapterSha256"], saved["baseSha256"]), (updated["adapterSha256"], ready["baseSha256"]))


if __name__ == "__main__":
    unittest.main()
