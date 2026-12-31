"""Usage: python suite.py <questions.jsonl> <results.json>. Exits with 3 when a pass rate is below 1.0, so that a crash (1) is not taken for a low score."""
import os
import sys

from azure.ai.evaluation import F1ScoreEvaluator, GroundednessEvaluator, RelevanceEvaluator, SimilarityEvaluator, evaluate
from openai import AzureOpenAI

ENDPOINT = os.environ["AZURE_OPENAI_ENDPOINT"]
KEY = os.environ["AZURE_OPENAI_API_KEY"]
API_VERSION = "2024-10-21"

client = AzureOpenAI(azure_endpoint=ENDPOINT, api_key=KEY, api_version=API_VERSION)
judge = {"azure_endpoint": ENDPOINT, "api_key": KEY, "azure_deployment": "judge", "api_version": API_VERSION}


def answer(question):
    messages = [{"role": "user", "content": question}]
    completion = client.chat.completions.create(model="support-chat", messages=messages, temperature=0)
    return {"answer": completion.choices[0].message.content}


def main(data, output):
    query, response = "${data.question}", "${target.answer}"
    context, truth = "${data.context}", "${data.truth}"
    evaluators = {
        "f1": (F1ScoreEvaluator(), {"response": response, "ground_truth": truth}),
        "groundedness": (GroundednessEvaluator(judge), {"query": query, "response": response, "context": context}),
        "relevance": (RelevanceEvaluator(judge), {"query": query, "response": response}),
        "similarity": (SimilarityEvaluator(judge), {"query": query, "response": response, "ground_truth": truth}),
    }
    result = evaluate(
        data=data,
        target=answer,
        evaluators={name: evaluator for name, (evaluator, _) in evaluators.items()},
        evaluator_config={name: {"column_mapping": columns} for name, (_, columns) in evaluators.items()},
        output_path=output,
        fail_on_evaluator_errors=True,
    )
    rates = {name: result["metrics"][f"{name}.binary_aggregate"] for name in evaluators}
    print("Pass rates:", rates)
    if not all(type(rate) in (int, float) and 0 <= rate <= 1 for rate in rates.values()):
        raise ValueError("A pass rate is not a number from 0 to 1")
    return 0 if all(rate == 1.0 for rate in rates.values()) else 3


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:]))
