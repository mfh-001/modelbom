// What changes when moving off a retiring model. Every note comes from the provider's own docs,
// linked in source. Checked by hand; update checked_on when re-checked.
export const BREAKING = {
  "checked_on": "2026-12-15",
  "changes": [
    {
      "platform": "OpenAI API",
      "from": [
        "gpt-4.1",
        "gpt-4.1-2025-04-14",
        "gpt-4.1-mini",
        "gpt-4.1-mini-2025-04-14",
        "gpt-4o",
        "gpt-4o-2024-08-06",
        "gpt-4o-2024-11-20",
        "gpt-4o-mini",
        "gpt-4o-mini-2024-07-18"
      ],
      "to": "gpt-6-luna",
      "notes": [
        {
          "text": "gpt-6-luna is a reasoning model, unlike the old model, and its reasoning effort defaults to medium.",
          "source": "https://developers.openai.com/api/docs/changelog"
        },
        {
          "text": "When reasoning effort is not none, remove temperature, top_p and top_logprobs, plus logprobs in Chat Completions or message.output_text.logprobs in the Responses include list.",
          "source": "https://developers.openai.com/api/docs/guides/latest-model?model=gpt-6-astra#migration-quickstart"
        },
        {
          "text": "max_tokens is deprecated in Chat Completions in favor of max_completion_tokens, which counts both visible output and reasoning tokens.",
          "source": "https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create"
        },
        {
          "text": "Newer models reject an explicit n parameter, even n=1.",
          "source": "https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create"
        },
        {
          "text": "In Chat Completions, gpt-6-luna supports function calling only when reasoning_effort is none.",
          "source": "https://developers.openai.com/api/docs/models/gpt-6-luna"
        },
        {
          "text": "Fine-tuning is listed as not supported for gpt-6-luna, while it was supported on the old model.",
          "source": "https://developers.openai.com/api/docs/models/gpt-6-luna"
        },
        {
          "text": "gpt-6-luna has only an undated snapshot, gpt-6-luna, so there is no pinned dated version to use.",
          "source": "https://developers.openai.com/api/docs/models/gpt-6-luna"
        },
        {
          "text": "Prompts over 272K input tokens are charged 2x input and cache rates and 1.5x output for the whole request.",
          "source": "https://developers.openai.com/api/docs/models/gpt-6-luna"
        },
        {
          "text": "OpenAI recommends comparing gpt-6-luna against your saved outputs, timings and costs before moving production traffic.",
          "source": "https://developers.openai.com/api/docs/deprecations"
        }
      ]
    },
    {
      "platform": "Microsoft Foundry",
      "from": [
        "gpt-4o",
        "gpt-4o-mini",
        "gpt-4.1",
        "gpt-4.1-mini"
      ],
      "to": null,
      "notes": [
        {
          "text": "Global Standard and Data Zone Standard deployments of gpt-4o 2024-05-13 auto-upgrade to gpt-5.1 2025-11-13, but Provisioned and Global Batch deployments do not.",
          "source": "https://learn.microsoft.com/en-us/azure/foundry/openai/concepts/model-retirements"
        },
        {
          "text": "Standard deployments set to NoAutoUpgrade stop working at retirement, and retirement dates cannot be extended.",
          "source": "https://learn.microsoft.com/en-us/azure/foundry/openai/concepts/model-retirements"
        },
        {
          "text": "On Azure, base inference for gpt-4o 2024-08-06 and 2024-11-20, gpt-4o-mini 2024-07-18 and gpt-4.1-mini 2025-04-14 retires on April 14, 2027. Microsoft names gpt-6-luna as the replacement for Global and Data Zone deployments, and gpt-5.1 (for gpt-4o) or gpt-5-mini (for the mini models) for Regional ones.",
          "source": "https://learn.microsoft.com/en-us/azure/foundry/openai/concepts/model-retirements"
        },
        {
          "text": "Fine-tuned gpt-4o and gpt-4o-mini deployments retire 2027-10-01 and fine-tuned gpt-4.1 and gpt-4.1-mini deployments retire 2027-10-14.",
          "source": "https://learn.microsoft.com/en-us/azure/foundry/openai/concepts/model-retirements"
        }
      ]
    }
  ]
};

// Change sets that apply to a model ID found in a repo, by its platforms.
export function changesFor(modelId, platforms) {
  const names = new Set(platforms.map((p) => p.platform));
  return BREAKING.changes.filter((c) => c.from.includes(modelId) && names.has(c.platform));
}

export function changesMarkdown(sets, escape = (s) => s) {
  const out = [];
  for (const c of sets) {
    out.push(`**${escape(c.platform)}${c.to ? `, moving to \`${c.to}\`` : ""}** (checked ${BREAKING.checked_on})`, "");
    for (const n of c.notes) out.push(`- ${escape(n.text)} ([source](<${n.source}>))`);
    out.push("");
  }
  return out.join("\n").trimEnd();
}
