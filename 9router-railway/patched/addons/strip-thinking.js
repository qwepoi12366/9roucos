"use strict";

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");
const { StringDecoder } = require("string_decoder");

const DEFAULT_DATA_DIR = path.join(process.env.APPDATA || process.env.HOME || __dirname, "9router");
const DEFAULT_HISTORY_FILE = path.join(DEFAULT_DATA_DIR, "thinking-history.json");
const MAX_ENTRIES = 150;
const MAX_THINKING_CHARS = 250000;
const MAX_ANSWER_PREVIEW_CHARS = 1200;
const SSE_KEEPALIVE_MS = 5000;
// Report slightly lower output token usage (~80% of visible answer tokens) so downstream
// clients like JanitorAI keep extra headroom below their per-message output token limit.
const USAGE_REPORT_SCALE = 0.8;

function adjustUsageObject(usage, { thinkingTokens = 0, answerChars = 0 } = {}) {
  if (!usage || typeof usage !== "object") return usage;
  const out = { ...usage };
  delete out.completion_tokens_details;
  delete out.output_tokens_details;

  const thinkSub = Math.max(0, Math.floor(thinkingTokens || 0));
  const answerEst = answerChars > 0 ? Math.max(1, Math.round((answerChars / 4) * USAGE_REPORT_SCALE)) : 0;

  if (typeof out.completion_tokens === "number") {
    const subtracted = Math.max(0, out.completion_tokens - thinkSub);
    const target = answerEst > 0 ? Math.min(subtracted, answerEst) : subtracted;
    out.completion_tokens = Math.max(1, target);
    if (typeof out.prompt_tokens === "number") {
      out.total_tokens = out.prompt_tokens + out.completion_tokens;
    }
  } else if (typeof out.output_tokens === "number") {
    const subtracted = Math.max(0, out.output_tokens - thinkSub);
    const target = answerEst > 0 ? Math.min(subtracted, answerEst) : subtracted;
    out.output_tokens = Math.max(1, target);
    if (typeof out.input_tokens === "number") {
      out.total_tokens = out.input_tokens + out.output_tokens;
    }
  }
  return out;
}

const REASONING_FIELD_NAMES = [
  "reasoning_content",
  "reasoning",
  "reasoning_details",
  "thinking",
  "thought",
  "thoughts",
];

const THINK_TAG_PAIRS = [
  { open: "<think>", close: "</think>" },
  { open: "<thinking>", close: "</thinking>" },
  { open: "<thought>", close: "</thought>" },
  { open: "<|thought|>", close: "<|/thought|>" },
  { open: "<|thought|>", close: "<|/thought|>" },
];

const CLOSE_TAGS = THINK_TAG_PAIRS.map((p) => p.close);
const MAX_TAG_LEN = Math.max(...THINK_TAG_PAIRS.flatMap((p) => [p.open.length, p.close.length]));

function isChatCompletionPath(urlStr) {
  if (!urlStr || typeof urlStr !== "string") return false;
  const pathname = urlStr.split("?")[0].replace(/\/+$/, "").toLowerCase();
  return (
    pathname === "/v1/chat/completions" ||
    pathname === "/api/v1/chat/completions" ||
    pathname === "/v1/v1/chat/completions" ||
    pathname === "/v1/responses" ||
    pathname === "/api/v1/responses" ||
    pathname === "/codex" ||
    pathname === "/responses" ||
    pathname === "/v1/messages" ||
    pathname === "/api/v1/messages"
  );
}

function stringifyReasoningValue(val) {
  if (typeof val === "string") return val;
  if (Array.isArray(val)) {
    return val
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          return item.text || item.content || item.thinking || item.summary || "";
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (val && typeof val === "object") {
    return val.text || val.content || val.thinking || "";
  }
  return "";
}

function isPartialTagPrefix(str) {
  if (!str || str[0] !== "<") return false;
  const lower = str.toLowerCase();
  for (const pair of THINK_TAG_PAIRS) {
    if (pair.open.startsWith(lower) || pair.close.startsWith(lower)) {
      return true;
    }
  }
  return false;
}

function findNextTag(lowerStr, fromIdx, tags) {
  let bestIdx = -1;
  let bestTag = null;
  for (const tag of tags) {
    const idx = lowerStr.indexOf(tag, fromIdx);
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
      bestIdx = idx;
      bestTag = tag;
    }
  }
  return bestIdx === -1 ? null : { idx: bestIdx, tag: bestTag };
}

/**
 * Streaming-safe filter that strips <think>...</think>, <thinking>...</thinking>,
 * <thought>...</thought>, <|thought|>...<|/thought|> (case-insensitive, even split across chunks),
 * as well as orphaned leading </think> tags when the opening tag was omitted by a chat template.
 */
function createThinkTagStreamFilter() {
  let inThinking = false;
  let justClosedThinking = false;
  let activeCloseTag = "</think>";
  let seenNonWsOutput = false;
  let checkedOrphan = false;
  let preBuffer = "";
  let thinkingChunks = [];

  function processText(input, flush) {
    let cleanOut = "";
    let thinkOut = "";
    let data = preBuffer + (input || "");
    preBuffer = "";

    if (!data) {
      return { clean: "", thinking: "" };
    }

    // Handle templates that omit <think> and only emit </think> at the end of thinking
    if (!checkedOrphan) {
      const leadTrimmed = data.replace(/^\s+/, "");
      if (!leadTrimmed) {
        if (!flush) {
          preBuffer = data;
          return { clean: "", thinking: "" };
        }
        checkedOrphan = true;
        cleanOut += data;
        if (cleanOut.trim()) seenNonWsOutput = true;
        return { clean: cleanOut, thinking: "" };
      }
      if (leadTrimmed.startsWith("<") && !flush) {
        const lowerLead = leadTrimmed.toLowerCase();
        const startsClose = CLOSE_TAGS.some((t) => t.startsWith(lowerLead));
        const startsOpen = THINK_TAG_PAIRS.some((p) => p.open.startsWith(lowerLead));
        if ((startsClose || startsOpen) && !CLOSE_TAGS.includes(lowerLead) && !THINK_TAG_PAIRS.some((p) => p.open === lowerLead)) {
          preBuffer = data;
          return { clean: "", thinking: "" };
        }
      }
      const lowerLead = leadTrimmed.toLowerCase();
      const matchedOrphanClose = CLOSE_TAGS.find((t) => lowerLead.startsWith(t));
      if (matchedOrphanClose) {
        checkedOrphan = true;
        inThinking = true;
        activeCloseTag = matchedOrphanClose;
        data = leadTrimmed.slice(matchedOrphanClose.length);
      } else if (leadTrimmed.startsWith("<") && !THINK_TAG_PAIRS.some((p) => lowerLead.startsWith(p.open))) {
        // First tag is non-think (e.g. <div>), wait only if partial tag
        checkedOrphan = true;
      } else if (!leadTrimmed.startsWith("<")) {
        checkedOrphan = true;
      }
    }

    let pos = 0;
    while (pos < data.length) {
      if (inThinking) {
        const lower = data.toLowerCase();
        const closeIdx = lower.indexOf(activeCloseTag, pos);
        if (closeIdx !== -1) {
          thinkOut += data.slice(pos, closeIdx);
          pos = closeIdx + activeCloseTag.length;
          inThinking = false;
          justClosedThinking = true;
        } else {
          // Check if tail ends with a partial prefix of activeCloseTag
          let holdLen = 0;
          if (!flush) {
            const maxCheck = Math.min(activeCloseTag.length - 1, data.length - pos);
            for (let len = maxCheck; len >= 1; len--) {
              const suffix = lower.slice(data.length - len);
              if (activeCloseTag.startsWith(suffix)) {
                holdLen = len;
                break;
              }
            }
          }
          const safePart = data.slice(pos, data.length - holdLen);
          thinkOut += safePart;
          preBuffer = holdLen > 0 ? data.slice(data.length - holdLen) : "";
          pos = data.length;
        }
      } else {
        if (justClosedThinking) {
          if (data[pos] === "\r" || data[pos] === "\n") {
            pos++;
            continue;
          }
          justClosedThinking = false;
        }
        const ltIdx = data.indexOf("<", pos);
        if (ltIdx === -1) {
          const out = data.slice(pos);
          cleanOut += out;
          if (out.trim()) seenNonWsOutput = true;
          pos = data.length;
        } else {
          if (ltIdx > pos) {
            const out = data.slice(pos, ltIdx);
            cleanOut += out;
            if (out.trim()) seenNonWsOutput = true;
          }
          const tail = data.slice(ltIdx);
          const lowerTail = tail.toLowerCase();

          // Exact match for open tag
          let matchedOpen = null;
          for (const pair of THINK_TAG_PAIRS) {
            if (lowerTail.startsWith(pair.open)) {
              matchedOpen = pair;
              break;
            }
          }
          if (matchedOpen) {
            inThinking = true;
            activeCloseTag = matchedOpen.close;
            pos = ltIdx + matchedOpen.open.length;
            continue;
          }

          // Exact match for stray close tag (drop silently)
          const matchedStrayClose = CLOSE_TAGS.find((t) => lowerTail.startsWith(t));
          if (matchedStrayClose) {
            pos = ltIdx + matchedStrayClose.length;
            continue;
          }

          // Partial tag prefix at end of chunk
          if (!flush && tail.length < MAX_TAG_LEN && isPartialTagPrefix(tail)) {
            preBuffer = tail;
            pos = data.length;
          } else if (!flush && tail[0] === "<" && isPartialTagPrefix(tail.slice(0, Math.min(tail.length, MAX_TAG_LEN)))) {
            // e.g. "<thi" followed by nothing, already handled; if longer like "<think" it's also < MAX_TAG_LEN
            cleanOut += "<";
            pos = ltIdx + 1;
          } else {
            cleanOut += "<";
            pos = ltIdx + 1;
          }
        }
      }
    }

    if (flush && preBuffer) {
      if (inThinking) {
        thinkOut += preBuffer;
      } else {
        cleanOut += preBuffer;
        if (preBuffer.trim()) seenNonWsOutput = true;
      }
      preBuffer = "";
    }

    return { clean: cleanOut, thinking: thinkOut };
  }

  return {
    push(chunk) {
      return processText(chunk, false);
    },
    flush() {
      return processText("", true);
    },
    isInThinking() {
      return inThinking;
    },
  };
}

/**
 * Strips thinking tags and thinking fields from a non-streaming JSON response object.
 * Returns a shallow-cloned cleaned object plus metadata about what was removed.
 */
function stripThinkingFromJson(obj) {
  if (!obj || typeof obj !== "object") {
    return { changed: false, data: obj, thinking: "", sources: [], removedChars: 0 };
  }

  let changed = false;
  const thinkingParts = [];
  const sources = new Set();
  let removedChars = 0;

  function addThinking(text, source) {
    if (!text || typeof text !== "string") return;
    thinkingParts.push(text);
    sources.add(source);
    removedChars += text.length;
    changed = true;
  }

  function cleanTaggedString(str) {
    if (typeof str !== "string" || !str) return str;
    const filter = createThinkTagStreamFilter();
    const r1 = filter.push(str);
    const r2 = filter.flush();
    const clean = r1.clean + r2.clean;
    const think = r1.thinking + r2.thinking;
    if (think || clean !== str) {
      if (think) addThinking(think, "<think>");
      else changed = true;
      return clean.replace(/^\s*\n+/, "");
    }
    return str;
  }

  // OpenAI Chat Completions format: { choices: [{ message: { content, reasoning_content, ... } }] }
  if (Array.isArray(obj.choices)) {
    const newChoices = obj.choices.map((choice) => {
      if (!choice || typeof choice !== "object") return choice;
      let newChoice = choice;

      if (choice.message && typeof choice.message === "object") {
        let msg = choice.message;
        const seenReasoningVals = [];
        for (const field of REASONING_FIELD_NAMES) {
          if (msg[field] !== undefined && msg[field] !== null && msg[field] !== "") {
            const extracted = stringifyReasoningValue(msg[field]);
            if (extracted && !seenReasoningVals.includes(extracted)) {
              seenReasoningVals.push(extracted);
              addThinking(extracted, field);
            } else {
              changed = true;
            }
            if (newChoice === choice) newChoice = { ...choice };
            const cloned = { ...msg };
            delete cloned[field];
            msg = cloned;
            newChoice.message = msg;
          }
        }
        if (typeof msg.content === "string") {
          const cleaned = cleanTaggedString(msg.content);
          if (cleaned !== msg.content) {
            if (newChoice === choice) newChoice = { ...choice };
            newChoice.message = { ...msg, content: cleaned };
          }
        } else if (Array.isArray(msg.content)) {
          let arrChanged = false;
          const cleanedBlocks = [];
          for (const block of msg.content) {
            if (block && typeof block === "object" && (block.type === "thinking" || block.type === "redacted_thinking" || block.type === "reasoning")) {
              const extracted = stringifyReasoningValue(block.thinking || block.text || block.content || block.reasoning || "");
              if (extracted) addThinking(extracted, block.type);
              else changed = true;
              arrChanged = true;
              continue;
            }
            if (block && typeof block === "object" && typeof block.text === "string") {
              const cleaned = cleanTaggedString(block.text);
              if (cleaned !== block.text) {
                arrChanged = true;
                cleanedBlocks.push({ ...block, text: cleaned });
                continue;
              }
            }
            cleanedBlocks.push(block);
          }
          if (arrChanged) {
            if (newChoice === choice) newChoice = { ...choice };
            newChoice.message = { ...msg, content: cleanedBlocks };
          }
        }
      }

      if (typeof choice.text === "string") {
        const cleaned = cleanTaggedString(choice.text);
        if (cleaned !== choice.text) {
          if (newChoice === choice) newChoice = { ...choice };
          newChoice.text = cleaned;
        }
      }

      return newChoice;
    });

    if (changed) {
      obj = { ...obj, choices: newChoices };
    }
  }

  // OpenAI Responses API format: { output: [{ type: "reasoning", ... }, ...] }
  if (Array.isArray(obj.output)) {
    let outChanged = false;
    const newOutput = [];
    for (const item of obj.output) {
      if (item && typeof item === "object" && item.type === "reasoning") {
        const extracted =
          stringifyReasoningValue(item.summary) ||
          stringifyReasoningValue(item.content) ||
          stringifyReasoningValue(item.text) ||
          stringifyReasoningValue(item.reasoning);
        if (extracted) addThinking(extracted, "responses.reasoning");
        else changed = true;
        outChanged = true;
        continue;
      }
      newOutput.push(item);
    }
    if (outChanged) {
      obj = { ...obj, output: newOutput };
    }
  }

  // Anthropic Messages API format: { type: "message", content: [{ type: "thinking", ... }, { type: "text", ... }] }
  if (obj.type === "message" && Array.isArray(obj.content)) {
    let cChanged = false;
    const newContent = [];
    for (const block of obj.content) {
      if (block && typeof block === "object" && (block.type === "thinking" || block.type === "redacted_thinking")) {
        const extracted = stringifyReasoningValue(block.thinking || block.text || "");
        if (extracted) addThinking(extracted, `anthropic.${block.type}`);
        else changed = true;
        cChanged = true;
        continue;
      }
      if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
        const cleaned = cleanTaggedString(block.text);
        if (cleaned !== block.text) {
          cChanged = true;
          newContent.push({ ...block, text: cleaned });
          continue;
        }
      }
      newContent.push(block);
    }
    if (cChanged) {
      obj = { ...obj, content: newContent };
    }
  }

  // Top-level reasoning fields (if any)
  for (const field of REASONING_FIELD_NAMES) {
    if (obj[field] !== undefined && obj[field] !== null && obj[field] !== "") {
      const extracted = stringifyReasoningValue(obj[field]);
      if (extracted) addThinking(extracted, field);
      else changed = true;
      const cloned = { ...obj };
      delete cloned[field];
      obj = cloned;
    }
  }

  // Adjust reported usage so stripped thinking tokens don't trip downstream output token limits
  if (obj.usage && typeof obj.usage === "object") {
    let answerChars = 0;
    const msg0 = obj.choices?.[0]?.message;
    if (msg0 && typeof msg0.content === "string") answerChars = msg0.content.length;
    else if (Array.isArray(obj.output)) {
      answerChars = obj.output
        .flatMap((o) => (Array.isArray(o?.content) ? o.content.map((c) => c?.text || "") : []))
        .join("").length;
    } else if (Array.isArray(obj.content)) {
      answerChars = obj.content.map((c) => c?.text || "").join("").length;
    }
    const hasReasoningTokens =
      (obj.usage.completion_tokens_details && obj.usage.completion_tokens_details.reasoning_tokens > 0) ||
      removedChars > 0;
    if (hasReasoningTokens || answerChars > 0) {
      const thinkingTokens = Math.ceil(removedChars / 4);
      obj = { ...obj, usage: adjustUsageObject(obj.usage, { thinkingTokens, answerChars }) };
      changed = true;
    }
  }

  return {
    changed,
    data: obj,
    thinking: thinkingParts.join("\n\n").trim(),
    sources: [...sources],
    removedChars,
  };
}

/**
 * Streaming SSE stripper supporting OpenAI Chat Completions, OpenAI Responses API,
 * and Anthropic Messages API streams.
 */
function createSseThinkingStripper() {
  const decoder = new StringDecoder("utf8");
  let lineBuf = "";
  let currentEventName = "";
  let choiceStates = new Map(); // index -> { filter, emittedAnyContent, pendingRole, pendingId, pendingModel, pendingCreated }
  let droppedOutputIndexes = new Set(); // Responses API reasoning items
  let reasoningSummaryParts = new Set(); // Responses API summary parts
  let droppedBlockIndexes = new Set(); // Anthropic thinking blocks
  let thinkingParts = [];
  let answerParts = [];
  const sources = new Set();
  let removedChars = 0;
  let cleanChars = 0;
  let sawAnyThinking = false;
  let upstreamModel = null;

  function getChoiceState(idx) {
    const key = idx == null ? 0 : idx;
    if (!choiceStates.has(key)) {
      choiceStates.set(key, {
        index: key,
        filter: createThinkTagStreamFilter(),
        meta: null,
      });
    }
    return choiceStates.get(key);
  }

  function recordThinking(text, source) {
    if (!text) return;
    sawAnyThinking = true;
    thinkingParts.push(text);
    sources.add(source);
    removedChars += text.length;
  }

  function recordAnswer(text) {
    if (!text) return;
    cleanChars += text.length;
    if (answerParts.join("").length < MAX_ANSWER_PREVIEW_CHARS) {
      answerParts.push(text);
    }
  }

  function makeContentSseChunk(meta, contentText) {
    const payload = {
      id: meta.id || "chatcmpl-stripped",
      object: meta.object || "chat.completion.chunk",
      created: meta.created || Math.floor(Date.now() / 1000),
      model: meta.model || "",
      choices: [
        {
          index: meta.index || 0,
          delta: { content: contentText },
          finish_reason: null,
        },
      ],
    };
    return `data: ${JSON.stringify(payload)}\n\n`;
  }

  function processEventBlock(rawBlock) {
    const lines = rawBlock.split(/\r?\n/);
    let eventName = currentEventName;
    currentEventName = "";
    const dataLines = [];
    const commentLines = [];

    for (const line of lines) {
      if (line.startsWith(":")) {
        commentLines.push(line);
      } else if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        let val = line.slice(5);
        if (val.startsWith(" ")) val = val.slice(1);
        dataLines.push(val);
      }
    }

    if (dataLines.length === 0) {
      return commentLines.length ? commentLines.join("\n") + "\n\n" : "";
    }

    const dataStr = dataLines.join("\n").trim();
    if (dataStr === "[DONE]") {
      let out = "";
      for (const st of choiceStates.values()) {
        const flushed = st.filter.flush();
        if (flushed.thinking) recordThinking(flushed.thinking, "<think>");
        if (flushed.clean) {
          recordAnswer(flushed.clean);
          out += makeContentSseChunk(st.meta || { index: st.index }, flushed.clean);
        }
      }
      choiceStates.clear();
      return out + "data: [DONE]\n\n";
    }

    let parsed;
    try {
      parsed = JSON.parse(dataStr);
    } catch {
      return rawBlock + "\n\n";
    }

    if (!parsed || typeof parsed !== "object") {
      return rawBlock + "\n\n";
    }

    let modified = false;

    // 0) Handle OpenAI trailing usage-only chunk (choices: [], usage: {...}) BEFORE choices check!
    if (parsed.usage && typeof parsed.usage === "object" && (!Array.isArray(parsed.choices) || parsed.choices.length === 0)) {
      const thinkingTokens = Math.ceil(removedChars / 4);
      const adjustedUsage = adjustUsageObject(parsed.usage, { thinkingTokens, answerChars: cleanChars });
      const updated = { ...parsed, usage: adjustedUsage };
      return `data: ${JSON.stringify(updated)}\n\n`;
    }

    // 1) OpenAI Chat Completions streaming chunk: { choices: [{ index, delta: { ... }, finish_reason }] }
    if (Array.isArray(parsed.choices) && parsed.choices.length > 0) {
      const outChunks = [];
      const newChoices = [];

      for (const choice of parsed.choices) {
        if (!choice || typeof choice !== "object") {
          newChoices.push(choice);
          continue;
        }
        const delta = choice.delta;
        if (!delta || typeof delta !== "object") {
          newChoices.push(choice);
          continue;
        }

        if (!upstreamModel && typeof parsed.model === "string" && parsed.model) upstreamModel = parsed.model;
        const st = getChoiceState(choice.index);
        if (!st.meta) {
          st.meta = {
            id: parsed.id,
            object: parsed.object,
            created: parsed.created,
            model: parsed.model,
            index: choice.index || 0,
          };
        }

        let clonedDelta = null;
        let extractedFieldThinking = false;
        const seenDeltaReasoning = [];

        // Strip separate reasoning fields from delta (deduplicating aliases like reasoning_content + reasoning)
        for (const field of REASONING_FIELD_NAMES) {
          if (delta[field] !== undefined && delta[field] !== null && delta[field] !== "") {
            const extracted = stringifyReasoningValue(delta[field]);
            if (extracted && !seenDeltaReasoning.includes(extracted)) {
              seenDeltaReasoning.push(extracted);
              recordThinking(extracted, field);
            }
            if (!clonedDelta) clonedDelta = { ...delta };
            delete clonedDelta[field];
            modified = true;
            extractedFieldThinking = true;
          }
        }

        // Handle array content blocks in delta (rare, e.g. thinking blocks inside delta.content)
        if (Array.isArray(delta.content)) {
          const textPieces = [];
          for (const block of delta.content) {
            if (block && typeof block === "object" && (block.type === "thinking" || block.type === "reasoning")) {
              const extracted = stringifyReasoningValue(block.thinking || block.text || "");
              if (extracted) recordThinking(extracted, block.type);
              modified = true;
              extractedFieldThinking = true;
            } else if (block && typeof block === "object" && typeof block.text === "string") {
              textPieces.push(block.text);
            } else if (typeof block === "string") {
              textPieces.push(block);
            }
          }
          if (!clonedDelta) clonedDelta = { ...delta };
          clonedDelta.content = textPieces.join("");
          modified = true;
        }

        const workingDelta = clonedDelta || delta;
        const hasToolCalls = Boolean(
          (Array.isArray(workingDelta.tool_calls) && workingDelta.tool_calls.length > 0) ||
            workingDelta.function_call
        );

        // Process textual content through think-tag stream filter
        if (typeof workingDelta.content === "string" && workingDelta.content.length > 0) {
          const res = st.filter.push(workingDelta.content);
          if (res.thinking) recordThinking(res.thinking, "<think>");

          if (res.clean) {
            recordAnswer(res.clean);
            if (hasToolCalls || choice.finish_reason) {
              if (!clonedDelta) clonedDelta = { ...delta };
              clonedDelta.content = res.clean;
              newChoices.push({ ...choice, delta: clonedDelta });
            } else {
              const outObj = { ...parsed, choices: [{ ...choice, delta: { content: res.clean } }] };
              outChunks.push(`data: ${JSON.stringify(outObj)}\n\n`);
            }
          } else if (hasToolCalls || choice.finish_reason || workingDelta.role) {
            if (!clonedDelta) clonedDelta = { ...delta };
            delete clonedDelta.content;
            if (choice.finish_reason) {
              const flushed = st.filter.flush();
              if (flushed.thinking) recordThinking(flushed.thinking, "<think>");
              if (flushed.clean) {
                recordAnswer(flushed.clean);
                clonedDelta.content = flushed.clean;
              }
            }
            newChoices.push({ ...choice, delta: clonedDelta });
          } else {
            modified = true;
          }
        } else {
          // No text content in this delta (could be role, tool_calls, finish_reason, usage, or stripped reasoning-only)
          if (choice.finish_reason) {
            const flushed = st.filter.flush();
            if (flushed.thinking) recordThinking(flushed.thinking, "<think>");
            if (flushed.clean) {
              recordAnswer(flushed.clean);
              outChunks.push(makeContentSseChunk(st.meta, flushed.clean));
            }
          }
          if (extractedFieldThinking && Object.keys(workingDelta).length === 0 && !choice.finish_reason && !parsed.usage) {
            modified = true;
          } else if (clonedDelta) {
            newChoices.push({ ...choice, delta: clonedDelta });
          } else {
            newChoices.push(choice);
          }
        }
      }

      if (outChunks.length > 0) {
        if (newChoices.length > 0 && (newChoices.some((c) => c.finish_reason || (c.delta && Object.keys(c.delta).length > 0)) || parsed.usage)) {
          const tailObj = { ...parsed, choices: newChoices };
          outChunks.push(`data: ${JSON.stringify(tailObj)}\n\n`);
        }
        return outChunks.join("");
      }

      if (newChoices.length === 0 && !parsed.usage) {
        return "";
      }

      if (modified) {
        const outObj = { ...parsed, choices: newChoices };
        if (outObj.usage && typeof outObj.usage === "object") {
          outObj.usage = adjustUsageObject(outObj.usage, {
            thinkingTokens: Math.ceil(removedChars / 4),
            answerChars: cleanChars,
          });
        }
        return `data: ${JSON.stringify(outObj)}\n\n`;
      }
      if (parsed.usage && typeof parsed.usage === "object") {
        const outObj = {
          ...parsed,
          usage: adjustUsageObject(parsed.usage, {
            thinkingTokens: Math.ceil(removedChars / 4),
            answerChars: cleanChars,
          }),
        };
        return `data: ${JSON.stringify(outObj)}\n\n`;
      }
      return rawBlock + "\n\n";
    }

    // 2) OpenAI Responses API streaming events: { type: "response.*", ... }
    const evType = parsed.type || eventName || "";
    if (typeof evType === "string" && evType.startsWith("response.")) {
      if (evType === "response.output_item.added" && parsed.item && parsed.item.type === "reasoning") {
        if (typeof parsed.output_index === "number") droppedOutputIndexes.add(parsed.output_index);
        sawAnyThinking = true;
        sources.add("responses.reasoning");
        return "";
      }
      if (
        (evType === "response.reasoning_summary_text.delta" ||
          evType === "response.reasoning_text.delta" ||
          evType === "response.reasoning.delta") &&
        typeof parsed.delta === "string"
      ) {
        recordThinking(parsed.delta, "responses.reasoning");
        return "";
      }
      if (
        evType === "response.reasoning_summary_part.added" ||
        evType === "response.reasoning_summary_part.done" ||
        evType === "response.reasoning_summary_text.done" ||
        evType === "response.reasoning_text.done" ||
        evType === "response.reasoning.done"
      ) {
        if (typeof parsed.text === "string" && parsed.text && !evType.endsWith(".delta")) {
          // Already captured deltas if streamed; ignore done duplicate
        }
        return "";
      }
      if (evType === "response.output_item.done" && typeof parsed.output_index === "number" && droppedOutputIndexes.has(parsed.output_index)) {
        droppedOutputIndexes.delete(parsed.output_index);
        return "";
      }
      if (evType === "response.completed" && parsed.response && typeof parsed.response === "object") {
        const cleanedResp = stripThinkingFromJson(parsed.response);
        if (cleanedResp.thinking && !sawAnyThinking) {
          recordThinking(cleanedResp.thinking, cleanedResp.sources[0] || "responses.reasoning");
        }
        if (cleanedResp.changed || cleanChars > 0) {
          const respOut = { ...cleanedResp.data };
          if (respOut.usage && typeof respOut.usage === "object") {
            respOut.usage = adjustUsageObject(respOut.usage, {
              thinkingTokens: Math.ceil(Math.max(removedChars, cleanedResp.removedChars) / 4),
              answerChars: Math.max(cleanChars, 0),
            });
          }
          return `event: ${evType}\ndata: ${JSON.stringify({ ...parsed, response: respOut })}\n\n`;
        }
      }
      if (evType === "response.output_text.delta" && typeof parsed.delta === "string") {
        const st = getChoiceState(parsed.output_index || 0);
        const res = st.filter.push(parsed.delta);
        if (res.thinking) recordThinking(res.thinking, "<think>");
        if (res.clean) {
          recordAnswer(res.clean);
          if (res.clean !== parsed.delta) {
            return `event: ${evType}\ndata: ${JSON.stringify({ ...parsed, delta: res.clean })}\n\n`;
          }
        } else {
          return "";
        }
      }
      return (eventName ? `event: ${eventName}\n` : "") + `data: ${dataStr}\n\n`;
    }

    // 3) Anthropic Messages API streaming events: { type: "content_block_*" | "message_delta" | ... }
    const aType = parsed.type || eventName || "";
    if (aType === "content_block_start" && parsed.content_block && (parsed.content_block.type === "thinking" || parsed.content_block.type === "redacted_thinking")) {
      if (typeof parsed.index === "number") droppedBlockIndexes.add(parsed.index);
      if (parsed.content_block.thinking) recordThinking(parsed.content_block.thinking, `anthropic.${parsed.content_block.type}`);
      else sawAnyThinking = true;
      sources.add(`anthropic.${parsed.content_block.type}`);
      return "";
    }
    if (aType === "content_block_delta" && parsed.delta && (parsed.delta.type === "thinking_delta" || parsed.delta.type === "signature_delta")) {
      if (parsed.delta.thinking) recordThinking(parsed.delta.thinking, "anthropic.thinking_delta");
      return "";
    }
    if ((aType === "content_block_stop" || aType === "content_block_delta") && typeof parsed.index === "number" && droppedBlockIndexes.has(parsed.index)) {
      if (aType === "content_block_stop") droppedBlockIndexes.delete(parsed.index);
      return "";
    }
    if (aType === "content_block_delta" && parsed.delta && parsed.delta.type === "text_delta" && typeof parsed.delta.text === "string") {
      const st = getChoiceState(parsed.index || 0);
      const res = st.filter.push(parsed.delta.text);
      if (res.thinking) recordThinking(res.thinking, "<think>");
      if (res.clean) {
        recordAnswer(res.clean);
        if (res.clean !== parsed.delta.text) {
          const updated = { ...parsed, delta: { ...parsed.delta, text: res.clean } };
          return (eventName ? `event: ${eventName}\n` : "") + `data: ${JSON.stringify(updated)}\n\n`;
        }
      } else {
        return "";
      }
    }
    if (aType === "message_delta" && parsed.usage && typeof parsed.usage === "object") {
      const adjustedUsage = adjustUsageObject(parsed.usage, {
        thinkingTokens: Math.ceil(removedChars / 4),
        answerChars: cleanChars,
      });
      const updated = { ...parsed, usage: adjustedUsage };
      return (eventName ? `event: ${eventName}\n` : "") + `data: ${JSON.stringify(updated)}\n\n`;
    }

    return (eventName ? `event: ${eventName}\n` : "") + `data: ${dataStr}\n\n`;
  }

  function pushBuffer(str) {
    if (!str) return "";
    lineBuf += str;
    let out = "";
    // Split into event blocks separated by blank lines (\r\n\r\n or \n\n)
    while (true) {
      const m = /\r?\n\r?\n/.exec(lineBuf);
      if (!m) break;
      const block = lineBuf.slice(0, m.index);
      lineBuf = lineBuf.slice(m.index + m[0].length);
      if (block.trim()) {
        out += processEventBlock(block);
      }
    }
    return out;
  }

  return {
    write(buf) {
      const str = typeof buf === "string" ? buf : decoder.write(buf);
      return pushBuffer(str);
    },
    end(buf) {
      let str = "";
      if (buf) str = typeof buf === "string" ? buf : decoder.write(buf);
      str += decoder.end();
      let out = pushBuffer(str);
      if (lineBuf.trim()) {
        out += processEventBlock(lineBuf);
        lineBuf = "";
      }
      return out;
    },
    isInThinking() {
      if (droppedOutputIndexes.size > 0 || droppedBlockIndexes.size > 0) return true;
      for (const st of choiceStates.values()) {
        if (st.filter.isInThinking()) return true;
      }
      return false;
    },
    getSummary() {
      const thinking = thinkingParts.join("");
      return {
        sawAnyThinking,
        upstreamModel: upstreamModel || null,
        thinking,
        thinkingChars: thinking.length,
        approxThinkingTokens: Math.ceil(thinking.length / 4),
        answerPreview: answerParts.join("").slice(0, MAX_ANSWER_PREVIEW_CHARS),
        answerChars: cleanChars,
        sources: [...sources],
      };
    },
  };
}

/**
 * Persistent store for stripped thinking blocks (in-memory + debounced atomic JSON file).
 */
function createThinkingStore(historyFile = DEFAULT_HISTORY_FILE, maxEntries = MAX_ENTRIES) {
  let entries = [];
  const listeners = new Set();
  let saveTimer = null;

  function loadFromDisk() {
    try {
      if (fs.existsSync(historyFile)) {
        const raw = fs.readFileSync(historyFile, "utf8");
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          entries = parsed.slice(0, maxEntries).map((e) => ({
            ...e,
            status: e.status === "streaming" ? "done" : e.status || "done",
          }));
        }
      }
    } catch {
      entries = [];
    }
  }

  function persistNow() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    try {
      const dir = path.dirname(historyFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = historyFile + ".tmp." + process.pid;
      try {
        const day = new Date().toISOString().slice(0, 10);
        const bak = historyFile + ".backup-" + day;
        if (!fs.existsSync(bak) && fs.existsSync(historyFile) && fs.statSync(historyFile).size > 2) {
          fs.copyFileSync(historyFile, bak);
        }
      } catch {}
      fs.writeFileSync(tmp, JSON.stringify(entries, null, 2), "utf8");
      fs.renameSync(tmp, historyFile);
    } catch {
      // Fail-open on disk write errors
    }
  }

  function schedulePersist() {
    if (saveTimer) return;
    saveTimer = setTimeout(persistNow, 600);
    if (typeof saveTimer.unref === "function") saveTimer.unref();
  }

  function emit(event, payload) {
    for (const fn of listeners) {
      try {
        fn(event, payload);
      } catch {
        // ignore broken subscriber
      }
    }
  }

  loadFromDisk();

  return {
    createEntry(meta) {
      const entry = {
        id: crypto.randomBytes(8).toString("hex"),
        timestamp: new Date().toISOString(),
        status: "streaming",
        endpoint: meta.endpoint || "/v1/chat/completions",
        model: meta.model || "unknown",
        stream: Boolean(meta.stream),
        sources: [],
        thinking: "",
        thinkingChars: 0,
        approxThinkingTokens: 0,
        answerPreview: "",
        answerChars: 0,
        durationMs: 0,
      };
      entries.unshift(entry);
      if (entries.length > maxEntries) {
        entries = entries.slice(0, maxEntries);
      }
      emit("entry_start", this.toSummary(entry));
      return entry.id;
    },
    appendThinking(id, chunk) {
      if (!id || !chunk) return;
      const entry = entries.find((e) => e.id === id);
      if (!entry) return;
      if (entry.thinking.length < MAX_THINKING_CHARS) {
        entry.thinking += chunk.slice(0, MAX_THINKING_CHARS - entry.thinking.length);
      }
      entry.thinkingChars = entry.thinking.length;
      entry.approxThinkingTokens = Math.ceil(entry.thinkingChars / 4);
      emit("entry_update", this.toSummary(entry));
    },
    setEntryModel(id, modelName) {
      const entry = entries.find((e) => e.id === id);
      if (!entry || !modelName) return;
      if (entry.model === "unknown" || !entry.model) {
        entry.model = modelName;
        schedulePersist();
      }
    },
    setAnswerPreview(id, preview, totalChars) {
      const entry = entries.find((e) => e.id === id);
      if (!entry) return;
      entry.answerPreview = (preview || "").slice(0, MAX_ANSWER_PREVIEW_CHARS);
      entry.answerChars = totalChars || entry.answerPreview.length;
    },
    finishEntry(id, status, extra = {}) {
      const entry = entries.find((e) => e.id === id);
      if (!entry) return;
      entry.status = status || "done";
      if (typeof extra.model === "string" && extra.model && (entry.model === "unknown" || !entry.model)) entry.model = extra.model;
      if (typeof extra.durationMs === "number") entry.durationMs = extra.durationMs;
      if (Array.isArray(extra.sources) && extra.sources.length) entry.sources = extra.sources;
      if (typeof extra.thinking === "string" && extra.thinking.length > entry.thinking.length) {
        entry.thinking = extra.thinking.slice(0, MAX_THINKING_CHARS);
      }
      entry.thinkingChars = entry.thinking.length;
      entry.approxThinkingTokens = Math.ceil(entry.thinkingChars / 4);
      if (typeof extra.answerPreview === "string" && extra.answerPreview) {
        entry.answerPreview = extra.answerPreview.slice(0, MAX_ANSWER_PREVIEW_CHARS);
      }
      if (typeof extra.answerChars === "number" && extra.answerChars > entry.answerChars) {
        entry.answerChars = extra.answerChars;
      }
      schedulePersist();
      emit("entry_done", this.toSummary(entry));
    },
    list(limit = 100) {
      return entries.slice(0, limit);
    },
    toSummary(e) {
      return {
        id: e.id,
        timestamp: e.timestamp,
        status: e.status,
        endpoint: e.endpoint,
        model: e.model,
        stream: e.stream,
        sources: e.sources,
        thinkingChars: e.thinkingChars,
        approxThinkingTokens: e.approxThinkingTokens,
        thinkingPreview: e.thinking.slice(0, 220),
        answerPreview: e.answerPreview.slice(0, 220),
        answerChars: e.answerChars,
        durationMs: e.durationMs,
      };
    },
    get(id) {
      return entries.find((e) => e.id === id) || null;
    },
    remove(id) {
      const idx = entries.findIndex((e) => e.id === id);
      if (idx === -1) return false;
      entries.splice(idx, 1);
      schedulePersist();
      emit("entry_delete", { id });
      return true;
    },
    clear() {
      entries = [];
      persistNow();
      emit("clear", {});
    },
    stats() {
      let totalThinkingChars = 0;
      let totalAnswerChars = 0;
      let withThinkingCount = 0;
      for (const e of entries) {
        totalThinkingChars += e.thinkingChars || 0;
        totalAnswerChars += e.answerChars || 0;
        if (e.thinkingChars > 0) withThinkingCount++;
      }
      return {
        totalEntries: entries.length,
        withThinkingCount,
        totalThinkingChars,
        totalApproxThinkingTokens: Math.ceil(totalThinkingChars / 4),
        totalAnswerChars,
      };
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    persistNow,
  };
}

function escapeHtmlScriptJson(obj) {
  return JSON.stringify(obj).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

/**
 * Self-contained Persian RTL dashboard page served at /dashboard/thinking.
 * Automatically mirrors 9router's Light/Dark theme (Tailwind .dark class + localStorage "theme").
 */
function renderThinkingDashboardHtml(store) {
  const initialData = escapeHtmlScriptJson({
    stats: store.stats(),
    entries: store.list(150).map((e) => store.toSummary(e)),
  });

  return `<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Stripped Thinking — 9Router</title>
  <style>
    :root {
      --bg: #f8f7f4;
      --surface: #ffffff;
      --surface-2: #f1efe9;
      --surface-3: #e7e4dc;
      --border: rgba(24, 24, 27, 0.09);
      --text: #18181b;
      --muted: #6b6b76;
      --primary: #d97706;
      --primary-soft: rgba(217, 119, 6, 0.12);
      --green: #16a34a;
      --green-soft: rgba(22, 163, 74, 0.12);
      --red: #dc2626;
      --red-soft: rgba(220, 38, 38, 0.12);
      --blue: #2563eb;
      --blue-soft: rgba(37, 99, 235, 0.12);
      --shadow: 0 1px 3px rgba(0,0,0,0.06);
      --font-sans: "Inter", "Vazirmatn", -apple-system, BlinkMacSystemFont, "Segoe UI", Tahoma, sans-serif;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
    }
    html.dark {
      --bg: #111113;
      --surface: #18181b;
      --surface-2: #222226;
      --surface-3: #2b2b31;
      --border: rgba(255, 255, 255, 0.09);
      --text: #f4f4f5;
      --muted: #a1a1aa;
      --primary: #f59e0b;
      --primary-soft: rgba(245, 158, 11, 0.16);
      --green: #22c55e;
      --green-soft: rgba(34, 197, 94, 0.16);
      --red: #ef4444;
      --red-soft: rgba(239, 68, 68, 0.16);
      --blue: #60a5fa;
      --blue-soft: rgba(96, 165, 250, 0.16);
      --shadow: 0 2px 8px rgba(0,0,0,0.35);
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { height: 100%; background: var(--bg); color: var(--text); font-family: var(--font-sans); font-size: 14px; line-height: 1.6; }
    .app { display: flex; flex-direction: column; height: 100vh; overflow: hidden; }
    .topbar {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
      padding: 14px 20px; background: var(--surface); border-bottom: 1px solid var(--border);
    }
    .topbar-right { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
    .badge-live {
      display: inline-flex; align-items: center; gap: 7px; padding: 4px 11px; border-radius: 999px;
      background: var(--green-soft); color: var(--green); font-size: 12px; font-weight: 600;
    }
    .badge-live.off { background: var(--red-soft); color: var(--red); }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; animation: pulse 2s infinite; }
    @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.35; } }
    .stats-row { display: flex; gap: 14px; flex-wrap: wrap; font-size: 12px; color: var(--muted); }
    .stats-row strong { color: var(--text); font-weight: 600; }
    .actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .btn {
      display: inline-flex; align-items: center; gap: 6px; padding: 7px 12px; border-radius: 8px;
      border: 1px solid var(--border); background: var(--surface-2); color: var(--text);
      font-family: inherit; font-size: 12.5px; font-weight: 500; cursor: pointer; transition: all 0.15s;
    }
    .btn:hover { background: var(--surface-3); }
    .btn.primary { background: var(--primary); color: #fff; border-color: transparent; }
    .btn.primary:hover { filter: brightness(1.06); }
    .btn.danger { color: var(--red); }
    .btn.danger:hover { background: var(--red-soft); }
    .toolbar {
      display: flex; flex-wrap: wrap; align-items: center; gap: 10px;
      padding: 10px 20px; background: var(--surface); border-bottom: 1px solid var(--border);
    }
    .search-input {
      flex: 1; min-width: 220px; padding: 8px 12px; border-radius: 8px;
      border: 1px solid var(--border); background: var(--surface-2); color: var(--text);
      font-family: inherit; font-size: 13px; outline: none;
    }
    .search-input:focus { border-color: var(--primary); }
    .pill-group { display: inline-flex; background: var(--surface-2); border-radius: 8px; padding: 3px; border: 1px solid var(--border); }
    .pill-btn {
      padding: 5px 11px; border-radius: 6px; border: none; background: transparent; color: var(--muted);
      font-family: inherit; font-size: 12px; cursor: pointer; font-weight: 500;
    }
    .pill-btn.active { background: var(--surface); color: var(--text); box-shadow: var(--shadow); }
    .main {
      flex: 1; display: grid; grid-template-columns: 360px 1fr; min-height: 0; overflow: hidden;
    }
    @media (max-width: 860px) {
      .main { grid-template-columns: 1fr; grid-template-rows: 44% 56%; }
    }
    .list-pane {
      border-left: 1px solid var(--border); background: var(--surface); overflow-y: auto; padding: 12px;
      display: flex; flex-direction: column; gap: 8px;
    }
    .card {
      padding: 12px; border-radius: 10px; border: 1px solid var(--border); background: var(--surface-2);
      cursor: pointer; transition: all 0.15s; text-align: right;
    }
    .card:hover { border-color: var(--primary); background: var(--surface); }
    .card.selected { border-color: var(--primary); background: var(--primary-soft); }
    .card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
    .model-tag {
      font-family: var(--font-mono); font-size: 12px; font-weight: 600; color: var(--primary);
      direction: ltr; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 200px;
    }
    .time-tag { font-size: 11px; color: var(--muted); white-space: nowrap; }
    .card-preview {
      font-size: 12.5px; color: var(--muted); display: -webkit-box; -webkit-line-clamp: 2;
      -webkit-box-orient: vertical; overflow: hidden; margin-bottom: 8px; min-height: 34px;
    }
    .card-meta { display: flex; flex-wrap: wrap; gap: 6px; font-size: 11px; }
    .chip {
      padding: 2px 7px; border-radius: 6px; background: var(--surface); color: var(--muted);
      border: 1px solid var(--border); font-family: var(--font-mono);
    }
    .chip.accent { background: var(--primary-soft); color: var(--primary); border-color: transparent; }
    .chip.streaming { background: var(--blue-soft); color: var(--blue); border-color: transparent; }
    .chip.none { opacity: 0.7; }
    .detail-pane {
      overflow-y: auto; padding: 20px; display: flex; flex-direction: column; gap: 16px;
    }
    .empty {
      margin: auto; text-align: center; color: var(--muted); max-width: 420px; padding: 36px 20px;
    }
    .empty h2 { color: var(--text); font-size: 16px; margin-bottom: 8px; }
    .detail-header {
      background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 16px;
      display: flex; flex-direction: column; gap: 12px; box-shadow: var(--shadow);
    }
    .detail-title-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
    .detail-model { font-family: var(--font-mono); font-size: 15px; font-weight: 700; color: var(--primary); direction: ltr; }
    .detail-actions { display: flex; flex-wrap: wrap; gap: 8px; }
    .metrics-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(135px, 1fr)); gap: 10px; }
    .metric {
      background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 9px 12px;
    }
    .metric-label { font-size: 11px; color: var(--muted); margin-bottom: 2px; }
    .metric-val { font-size: 14px; font-weight: 700; font-family: var(--font-mono); }
    .box {
      background: var(--surface); border: 1px solid var(--border); border-radius: 12px; overflow: hidden;
      display: flex; flex-direction: column; flex: 1; min-height: 260px; box-shadow: var(--shadow);
    }
    .box-head {
      padding: 10px 14px; background: var(--surface-2); border-bottom: 1px solid var(--border);
      display: flex; align-items: center; justify-content: space-between; font-size: 12.5px; font-weight: 600;
    }
    .box-body {
      padding: 16px; overflow: auto; flex: 1; white-space: pre-wrap; word-break: break-word;
      font-family: var(--font-mono); font-size: 13px; line-height: 1.75; color: var(--text);
      background: var(--bg); unicode-bidi: plaintext;
    }
    .answer-box {
      background: var(--surface); border: 1px solid var(--border); border-radius: 12px; overflow: hidden;
      display: none;
    }
    .answer-box.open { display: block; }
    .toast {
      position: fixed; bottom: 20px; left: 20px; background: var(--text); color: var(--bg);
      padding: 8px 14px; border-radius: 8px; font-size: 12.5px; opacity: 0; pointer-events: none;
      transition: opacity 0.2s; z-index: 999;
    }
    .toast.show { opacity: 1; }
  </style>
</head>
<body>
  <div class="app">
    <header class="topbar">
      <div class="topbar-right">
        <span id="liveBadge" class="badge-live"><span class="dot"></span><span>حذف تینکینگ فعال است</span></span>
        <div class="stats-row" id="statsRow"></div>
      </div>
      <div class="actions">
        <button class="btn" id="refreshBtn" title="به‌روزرسانی">به‌روزرسانی</button>
        <button class="btn danger" id="clearAllBtn" title="پاک‌کردن کل تاریخچه">پاک‌کردن همه</button>
      </div>
    </header>

    <div class="toolbar">
      <input id="searchInput" class="search-input" type="search" placeholder="جست‌وجو در مدل یا متن تینکینگ..." />
      <div class="pill-group" id="filterGroup">
        <button class="pill-btn active" data-filter="all">همه پیام‌ها</button>
        <button class="pill-btn" data-filter="with-thinking">فقط دارای تینکینگ</button>
      </div>
    </div>

    <div class="main">
      <section class="list-pane" id="listPane"></section>
      <section class="detail-pane" id="detailPane"></section>
    </div>
  </div>
  <div class="toast" id="toast"></div>

  <script>
    const INITIAL = ${initialData};
    let summaries = INITIAL.entries || [];
    let stats = INITIAL.stats || {};
    let selectedId = summaries[0] ? summaries[0].id : null;
    const detailCache = new Map();
    let filterMode = "all";
    let searchQuery = "";
    let showAnswerBox = false;

    function syncThemeFrom9Router() {
      try {
        const saved = localStorage.getItem("theme");
        const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
        const isDark = saved === "dark" || (!saved && prefersDark);
        document.documentElement.classList.toggle("dark", isDark);
      } catch {}
    }
    syncThemeFrom9Router();
    window.addEventListener("storage", syncThemeFrom9Router);

    function showToast(msg) {
      const el = document.getElementById("toast");
      el.textContent = msg;
      el.classList.add("show");
      clearTimeout(el._t);
      el._t = setTimeout(() => el.classList.remove("show"), 2000);
    }

    function fmtNum(n) {
      return Number(n || 0).toLocaleString("en-US");
    }

    function fmtTime(iso) {
      try {
        const d = new Date(iso);
        return d.toLocaleTimeString("fa-IR", { hour: "2-digit", minute: "2-digit", second: "2-digit" }) +
          " · " + d.toLocaleDateString("fa-IR", { month: "short", day: "numeric" });
      } catch { return iso || ""; }
    }

    function fmtDuration(ms) {
      if (!ms || ms < 0) return "—";
      if (ms < 1000) return ms + " ms";
      return (ms / 1000).toFixed(1) + " s";
    }

    function renderStats() {
      const row = document.getElementById("statsRow");
      row.innerHTML =
        "<span>پیام‌ها: <strong>" + fmtNum(stats.totalEntries) + "</strong></span>" +
        "<span>تینکینگ حذف‌شده: <strong>" + fmtNum(stats.totalApproxThinkingTokens) + "</strong> توکن (" + fmtNum(stats.totalThinkingChars) + " کاراکتر)</span>" +
        "<span>پاسخ ارسال‌شده: <strong>" + fmtNum(stats.totalAnswerChars) + "</strong> کاراکتر</span>";
    }

    function matchesFilter(item) {
      if (filterMode === "with-thinking" && !(item.thinkingChars > 0)) return false;
      if (!searchQuery) return true;
      const q = searchQuery.toLowerCase();
      const hay = [
        item.model,
        item.endpoint,
        item.thinkingPreview,
        item.answerPreview,
        (item.sources || []).join(" ")
      ].join(" ").toLowerCase();
      if (hay.includes(q)) return true;
      const full = detailCache.get(item.id);
      if (full && full.thinking && full.thinking.toLowerCase().includes(q)) return true;
      return false;
    }

    function isRtlText(s) {
      return /[\\u0600-\\u06FF\\u0750-\\u077F\\u08A0-\\u08FF]/.test(String(s || ""));
    }

    function renderList() {
      const pane = document.getElementById("listPane");
      const visible = summaries.filter(matchesFilter);
      if (!visible.length) {
        pane.innerHTML = '<div class="empty"><h2>موردی پیدا نشد</h2><p>هنوز پیامی با این فیلتر ثبت نشده است. به‌محض ارسال پیام جدید از janitorai، اینجا به‌صورت زنده ظاهر می‌شود.</p></div>';
        return;
      }
      pane.innerHTML = visible.map((item) => {
        const isSel = item.id === selectedId;
        const srcText = (item.sources && item.sources.length) ? item.sources.join(", ") : "بدون تینکینگ";
        const previewText = item.thinkingPreview || item.answerPreview || "(در حال فکر کردن...)";
        const previewDir = isRtlText(previewText) ? "rtl" : "ltr";
        const statusChip = item.status === "streaming"
          ? '<span class="chip streaming">در حال دریافت...</span>'
          : (item.thinkingChars > 0
              ? '<span class="chip accent">~' + fmtNum(item.approxThinkingTokens) + ' توکن حذف‌شده</span>'
              : '<span class="chip none">بدون تینکینگ</span>');
        return '<div class="card' + (isSel ? ' selected' : '') + '" data-id="' + item.id + '">' +
          '<div class="card-head">' +
            '<span class="model-tag" title="' + escapeAttr(item.model) + '">' + escapeHtml(item.model) + '</span>' +
            '<span class="time-tag">' + escapeHtml(fmtTime(item.timestamp)) + '</span>' +
          '</div>' +
          '<div class="card-preview" dir="' + previewDir + '" style="unicode-bidi:plaintext">' + escapeHtml(previewText) + '</div>' +
          '<div class="card-meta">' +
            statusChip +
            '<span class="chip">' + escapeHtml(srcText) + '</span>' +
            (item.durationMs ? '<span class="chip">' + escapeHtml(fmtDuration(item.durationMs)) + '</span>' : '') +
          '</div>' +
        '</div>';
      }).join("");

      pane.querySelectorAll(".card").forEach((card) => {
        card.addEventListener("click", () => selectEntry(card.getAttribute("data-id")));
      });
    }

    function escapeHtml(s) {
      return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }
    function escapeAttr(s) {
      return escapeHtml(s).replace(/"/g, "&quot;");
    }

    async function selectEntry(id) {
      selectedId = id;
      showAnswerBox = false;
      renderList();
      if (!id) {
        renderDetail(null);
        return;
      }
      if (detailCache.has(id)) {
        renderDetail(detailCache.get(id));
      }
      try {
        const res = await fetch("/api/strip-thinking/entries/" + encodeURIComponent(id));
        if (res.ok) {
          const data = await res.json();
          detailCache.set(id, data);
          if (selectedId === id) renderDetail(data);
        }
      } catch {}
    }

    function renderDetail(entry) {
      const pane = document.getElementById("detailPane");
      if (!entry) {
        pane.innerHTML = '<div class="empty"><h2>تینکینگی انتخاب نشده است</h2><p>از فهرست سمت راست یک پیام را انتخاب کنید تا متن کامل تینکینگ حذف‌شده‌ی آن را ببینید.</p></div>';
        return;
      }
      const savedPct = (entry.thinkingChars + entry.answerChars) > 0
        ? Math.round((entry.thinkingChars / (entry.thinkingChars + entry.answerChars)) * 100)
        : 0;

      pane.innerHTML =
        '<div class="detail-header">' +
          '<div class="detail-title-row">' +
            '<div>' +
              '<div class="detail-model">' + escapeHtml(entry.model) + '</div>' +
              '<div class="time-tag">' + escapeHtml(fmtTime(entry.timestamp)) + ' · مسیر: <span dir="ltr">' + escapeHtml(entry.endpoint) + '</span></div>' +
            '</div>' +
            '<div class="detail-actions">' +
              '<button class="btn primary" id="copyThinkBtn">کپی تینکینگ</button>' +
              '<button class="btn" id="dlThinkBtn">دانلود .txt</button>' +
              '<button class="btn" id="toggleAnsBtn">' + (showAnswerBox ? 'مخفی‌کردن خلاصه جواب' : 'خلاصه جواب ارسال‌شده') + '</button>' +
              '<button class="btn danger" id="delOneBtn">حذف</button>' +
            '</div>' +
          '</div>' +
          '<div class="metrics-grid">' +
            '<div class="metric"><div class="metric-label">تفکر حذف‌شده</div><div class="metric-val">' + fmtNum(entry.thinkingChars) + ' کاراکتر (~' + fmtNum(entry.approxThinkingTokens) + ' توکن)</div></div>' +
            '<div class="metric"><div class="metric-label">جواب ارسال‌شده به سایت</div><div class="metric-val">' + fmtNum(entry.answerChars) + ' کاراکتر</div></div>' +
            '<div class="metric"><div class="metric-label">درصد صرفه‌جویی در سقف نمایش</div><div class="metric-val">' + savedPct + '%</div></div>' +
            '<div class="metric"><div class="metric-label">مدت زمان</div><div class="metric-val">' + escapeHtml(fmtDuration(entry.durationMs)) + '</div></div>' +
            '<div class="metric"><div class="metric-label">منبع حذف</div><div class="metric-val" dir="ltr">' + escapeHtml((entry.sources && entry.sources.length) ? entry.sources.join(", ") : "هیچ") + '</div></div>' +
          '</div>' +
        '</div>' +
        '<div class="box">' +
          '<div class="box-head">' +
            '<span>متن کامل تینکینگ حذف‌شده</span>' +
            '<span class="time-tag">' + (entry.status === "streaming" ? "زنده در حال ثبت..." : "ثبت‌شده") + '</span>' +
          '</div>' +
          '<div class="box-body" id="thinkBody">' +
            (entry.thinking ? escapeHtml(entry.thinking) : "این پیام بخش تینکینگ جداگانه یا تگ <think> نداشت.") +
          '</div>' +
        '</div>' +
        '<div class="answer-box' + (showAnswerBox ? ' open' : '') + '">' +
          '<div class="box-head"><span>پیش‌نمایش جواب ارسال‌شده به janitorai (حداکثر ۱۲۰۰ کاراکتر اول)</span></div>' +
          '<div class="box-body" style="max-height:220px">' + escapeHtml(entry.answerPreview || "(متنی ثبت نشده)") + '</div>' +
        '</div>';

      const thinkEl = document.getElementById("thinkBody");
      if (thinkEl && entry.status === "streaming") {
        thinkEl.scrollTop = thinkEl.scrollHeight;
      }

      document.getElementById("copyThinkBtn").onclick = async () => {
        try {
          await navigator.clipboard.writeText(entry.thinking || "");
          showToast("متن تینکینگ کپی شد");
        } catch {
          showToast("کپی انجام نشد");
        }
      };
      document.getElementById("dlThinkBtn").onclick = () => {
        const blob = new Blob([entry.thinking || ""], { type: "text/plain;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "thinking-" + (entry.model || "model").replace(/[^a-zA-Z0-9._-]/g, "_") + "-" + entry.id + ".txt";
        a.click();
        URL.revokeObjectURL(url);
      };
      document.getElementById("toggleAnsBtn").onclick = () => {
        showAnswerBox = !showAnswerBox;
        renderDetail(entry);
      };
      document.getElementById("delOneBtn").onclick = async () => {
        await fetch("/api/strip-thinking/entries/" + encodeURIComponent(entry.id), { method: "DELETE" });
        detailCache.delete(entry.id);
        showToast("حذف شد");
      };
    }

    async function refreshAll() {
      try {
        const res = await fetch("/api/strip-thinking/entries?limit=150");
        if (!res.ok) return;
        const data = await res.json();
        summaries = data.entries || [];
        stats = data.stats || stats;
        renderStats();
        renderList();
        if (selectedId && !summaries.some((s) => s.id === selectedId)) {
          selectedId = summaries[0] ? summaries[0].id : null;
        }
        if (selectedId) {
          const r2 = await fetch("/api/strip-thinking/entries/" + encodeURIComponent(selectedId));
          if (r2.ok) {
            const full = await r2.json();
            detailCache.set(selectedId, full);
            renderDetail(full);
          }
        } else {
          renderDetail(null);
        }
      } catch {}
    }

    document.getElementById("refreshBtn").onclick = () => { refreshAll(); showToast("به‌روزرسانی شد"); };
    document.getElementById("clearAllBtn").onclick = async () => {
      if (!summaries.length) return;
      if (!confirm("کل تاریخچه تینکینگ پاک شود؟ این عمل برگشت‌پذیر نیست.")) return;
      await fetch("/api/strip-thinking/entries", { method: "DELETE" });
      detailCache.clear();
      selectedId = null;
      showToast("همه موارد پاک شدند");
    };
    document.getElementById("searchInput").addEventListener("input", (e) => {
      searchQuery = e.target.value.trim();
      renderList();
    });
    document.querySelectorAll("#filterGroup .pill-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("#filterGroup .pill-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        filterMode = btn.getAttribute("data-filter");
        renderList();
      });
    });

    let sseReconnectTimer = null;
    function connectStream() {
      const badge = document.getElementById("liveBadge");
      const es = new EventSource("/api/strip-thinking/stream");
      es.onopen = () => {
        badge.classList.remove("off");
        badge.lastElementChild.textContent = "حذف تینکینگ فعال است";
      };
      es.onerror = () => {
        badge.classList.add("off");
        badge.lastElementChild.textContent = "در حال اتصال مجدد...";
        es.close();
        clearTimeout(sseReconnectTimer);
        sseReconnectTimer = setTimeout(connectStream, 2500);
      };
      es.addEventListener("entry_start", (ev) => {
        const item = JSON.parse(ev.data);
        summaries = [item, ...summaries.filter((s) => s.id !== item.id)];
        if (!selectedId) selectedId = item.id;
        renderList();
        if (selectedId === item.id) selectEntry(item.id);
      });
      es.addEventListener("entry_update", (ev) => {
        const item = JSON.parse(ev.data);
        const idx = summaries.findIndex((s) => s.id === item.id);
        if (idx !== -1) summaries[idx] = item;
        else summaries.unshift(item);
        if (selectedId === item.id) {
          detailCache.delete(item.id);
          clearTimeout(connectStream._u);
          connectStream._u = setTimeout(() => selectEntry(item.id), 300);
        }
        renderList();
      });
      es.addEventListener("entry_done", async (ev) => {
        const item = JSON.parse(ev.data);
        const idx = summaries.findIndex((s) => s.id === item.id);
        if (idx !== -1) summaries[idx] = item;
        else summaries.unshift(item);
        detailCache.delete(item.id);
        try {
          const r = await fetch("/api/strip-thinking/entries?limit=1");
          if (r.ok) {
            const d = await r.json();
            if (d.stats) { stats = d.stats; renderStats(); }
          }
        } catch {}
        renderList();
        if (selectedId === item.id) selectEntry(item.id);
      });
      es.addEventListener("entry_delete", (ev) => {
        const { id } = JSON.parse(ev.data);
        summaries = summaries.filter((s) => s.id !== id);
        detailCache.delete(id);
        if (selectedId === id) selectedId = summaries[0] ? summaries[0].id : null;
        renderList();
        selectEntry(selectedId);
        refreshAll();
      });
      es.addEventListener("clear", () => {
        summaries = [];
        detailCache.clear();
        selectedId = null;
        stats = { totalEntries: 0, withThinkingCount: 0, totalThinkingChars: 0, totalApproxThinkingTokens: 0, totalAnswerChars: 0 };
        renderStats();
        renderList();
        renderDetail(null);
      });
    }

    renderStats();
    renderList();
    if (selectedId) selectEntry(selectedId);
    else renderDetail(null);
    connectStream();
  </script>
</body>
</html>`;
}

/**
 * Handles /dashboard/thinking and /api/strip-thinking/* routes directly in custom-server.js.
 * Returns true if the request was handled.
 */
function handleThinkingRoute(req, res, store) {
  const urlStr = req.url || "";
  const pathname = urlStr.split("?")[0].replace(/\/+$/, "");

  if (req.method === "GET" && pathname === "/dashboard/thinking") {
    const html = renderThinkingDashboardHtml(store);
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(html);
    return true;
  }

  if (req.method === "GET" && pathname === "/api/strip-thinking/config") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(
      JSON.stringify({
        enabled: true,
        version: "1.0.0",
        stats: store.stats(),
      })
    );
    return true;
  }

  if (req.method === "GET" && pathname === "/api/strip-thinking/entries") {
    let limit = 100;
    try {
      const u = new URL(urlStr, "http://127.0.0.1");
      const l = parseInt(u.searchParams.get("limit") || "100", 10);
      if (Number.isFinite(l) && l > 0 && l <= 500) limit = l;
    } catch {}
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(
      JSON.stringify({
        stats: store.stats(),
        entries: store.list(limit).map((e) => store.toSummary(e)),
      })
    );
    return true;
  }

  if (req.method === "DELETE" && pathname === "/api/strip-thinking/entries") {
    store.clear();
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true }));
    return true;
  }

  const entryMatch = /^\/api\/strip-thinking\/entries\/([a-zA-Z0-9_-]+)$/.exec(pathname);
  if (entryMatch) {
    const id = entryMatch[1];
    if (req.method === "GET") {
      const entry = store.get(id);
      if (!entry) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Not found" }));
        return true;
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(entry));
      return true;
    }
    if (req.method === "DELETE") {
      const removed = store.remove(id);
      res.writeHead(removed ? 200 : 404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: removed }));
      return true;
    }
  }

  if (req.method === "GET" && pathname === "/api/strip-thinking/stream") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");
    const unsub = store.subscribe((event, payload) => {
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch {
        unsub();
      }
    });
    const hb = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        clearInterval(hb);
        unsub();
      }
    }, 15000);
    if (typeof hb.unref === "function") hb.unref();
    req.on("close", () => {
      clearInterval(hb);
      unsub();
    });
    return true;
  }

  return false;
}

/**
 * Wraps a Node HTTP ServerResponse for /v1/chat/completions (and /v1/responses, /v1/messages)
 * so thinking tokens are stripped before reaching downstream clients while still being saved to store.
 */
function attachThinkingStripperToResponse(req, res, store, meta) {
  const startedAt = Date.now();
  let entryId = null;
  let sseStripper = null;
  let jsonChunks = [];
  let jsonBytes = 0;
  let upstreamDecoder = null;
  let mode = null; // "sse" | "json" | "passthrough"
  let lastClientWriteAt = Date.now();
  let keepAliveTimer = null;
  let finished = false;
  let headersSentToClient = false;

  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);
  const origWriteHead = res.writeHead.bind(res);
  const origSetHeader = res.setHeader.bind(res);
  const origRemoveHeader = res.removeHeader.bind(res);
  const origFlushHeaders = res.flushHeaders.bind(res);

  function ensureEntry() {
    if (!entryId) {
      entryId = store.createEntry({
        endpoint: (req.url || "").split("?")[0],
        model: meta.model || "unknown",
        stream: mode === "sse" || meta.stream,
      });
    }
    return entryId;
  }

  // Model name may be discovered in the request body AFTER this stripper is attached (large prompts),
  // so register a callback that updates the entry as soon as the model is known.
  if (meta && typeof meta.onModel !== "function") {
    meta.onModel = (modelName) => {
      if (entryId && modelName) store.setEntryModel(entryId, modelName);
    };
  }

  function stopKeepAlive() {
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
  }

  function startKeepAlive() {
    if (keepAliveTimer) return;
    keepAliveTimer = setInterval(() => {
      if (finished || mode !== "sse" || !sseStripper) return stopKeepAlive();
      if (sseStripper.isInThinking() && Date.now() - lastClientWriteAt >= SSE_KEEPALIVE_MS) {
        lastClientWriteAt = Date.now();
        try {
          origWrite(": thinking\n\n");
        } catch {}
      }
    }, 2000);
    if (typeof keepAliveTimer.unref === "function") keepAliveTimer.unref();
  }

  function writeCleanToClient(strOrBuf) {
    if (!strOrBuf || (typeof strOrBuf === "string" && strOrBuf.length === 0) || (Buffer.isBuffer(strOrBuf) && strOrBuf.length === 0)) {
      return;
    }
    lastClientWriteAt = Date.now();
    origWrite(strOrBuf);
  }

  function setupDecompressor(encoding, onText, onEnd) {
    const dec = new StringDecoder("utf8");
    const handleDecoded = (buf) => {
      const str = typeof buf === "string" ? buf : dec.write(buf);
      if (str) onText(str);
    };
    if (!encoding || encoding === "identity") {
      return {
        write(chunk) {
          handleDecoded(chunk);
        },
        end(chunk) {
          if (chunk) handleDecoded(chunk);
          const tail = dec.end();
          if (tail) onText(tail);
          onEnd();
        },
      };
    }

    let stream;
    const enc = String(encoding).toLowerCase().trim();
    if (enc === "gzip" || enc === "x-gzip") stream = zlib.createGunzip();
    else if (enc === "deflate") stream = zlib.createInflate();
    else if (enc === "br") stream = zlib.createBrotliDecompress();
    else {
      return {
        write(chunk) { handleDecoded(chunk); },
        end(chunk) { if (chunk) handleDecoded(chunk); const tail = dec.end(); if (tail) onText(tail); onEnd(); },
      };
    }

    stream.on("data", handleDecoded);
    stream.on("end", () => {
      const tail = dec.end();
      if (tail) onText(tail);
      onEnd();
    });
    stream.on("error", () => {
      onEnd();
    });

    return {
      write(chunk) {
        stream.write(chunk);
      },
      end(chunk) {
        if (chunk) stream.end(chunk);
        else stream.end();
      },
    };
  }

  function detectAndInitMode(contentType) {
    if (mode) return;
    const ct = String(contentType || "").toLowerCase();
    if (ct.includes("text/event-stream")) {
      mode = "sse";
      ensureEntry();
      sseStripper = createSseThinkingStripper();
      let prevThinkingLen = 0;
      upstreamDecoder = setupDecompressor(
        origGetHeader("content-encoding"),
        (text) => {
          const cleaned = sseStripper.write(text);
          const summary = sseStripper.getSummary();
          if (summary.thinking.length > prevThinkingLen) {
            store.appendThinking(entryId, summary.thinking.slice(prevThinkingLen));
            prevThinkingLen = summary.thinking.length;
          }
          if (cleaned) writeCleanToClient(cleaned);
        },
        () => {
          const tail = sseStripper.end();
          const summary = sseStripper.getSummary();
          if (summary.thinking.length > prevThinkingLen) {
            store.appendThinking(entryId, summary.thinking.slice(prevThinkingLen));
            prevThinkingLen = summary.thinking.length;
          }
          if (tail) writeCleanToClient(tail);
          stopKeepAlive();
          if (!finished) {
            finished = true;
            store.finishEntry(entryId, "done", {
              durationMs: Date.now() - startedAt,
              sources: summary.sources,
              answerPreview: summary.answerPreview,
              answerChars: summary.answerChars,
              model: summary.upstreamModel || null,
            });
          }
          origEnd();
        }
      );
      startKeepAlive();
    } else if (ct.includes("application/json") || ct.includes("text/json") || ct === "") {
      mode = "json";
      upstreamDecoder = setupDecompressor(
        origGetHeader("content-encoding"),
        (text) => {
          jsonBytes += text.length;
          if (jsonBytes <= 20 * 1024 * 1024) {
            jsonChunks.push(text);
          }
        },
        () => {
          stopKeepAlive();
          if (!finished) {
            finished = true;
            const raw = jsonChunks.join("");
            try {
              const parsed = JSON.parse(raw);
              const result = stripThinkingFromJson(parsed);
              if (result.thinking || meta.stream || result.removedChars > 0) {
                ensureEntry();
                let answerPreview = "";
                let answerChars = 0;
                const msg0 = result.data?.choices?.[0]?.message;
                if (msg0 && typeof msg0.content === "string") {
                  answerPreview = msg0.content.slice(0, MAX_ANSWER_PREVIEW_CHARS);
                  answerChars = msg0.content.length;
                } else if (Array.isArray(result.data?.output)) {
                  const txt = result.data.output
                    .flatMap((o) => (Array.isArray(o?.content) ? o.content.map((c) => c?.text || "") : []))
                    .join("");
                  answerPreview = txt.slice(0, MAX_ANSWER_PREVIEW_CHARS);
                  answerChars = txt.length;
                } else if (Array.isArray(result.data?.content)) {
                  const txt = result.data.content.map((c) => c?.text || "").join("");
                  answerPreview = txt.slice(0, MAX_ANSWER_PREVIEW_CHARS);
                  answerChars = txt.length;
                }
                store.finishEntry(entryId, "done", {
                  durationMs: Date.now() - startedAt,
                  sources: result.sources,
                  thinking: result.thinking,
                  answerPreview,
                  answerChars,
                  model: typeof result.data?.model === "string" ? result.data.model : null,
                });
              }
              if (result.changed) {
                origEnd(JSON.stringify(result.data));
                return;
              }
            } catch {
              // Not valid JSON, pass through verbatim
            }
            origEnd(raw);
          }
        }
      );
    } else {
      mode = "passthrough";
      upstreamDecoder = null;
    }
  }

  function origGetHeader(name) {
    if (typeof res.getHeader === "function") return res.getHeader(name);
    return undefined;
  }

  function sanitizeResponseHeaders() {
    const ct = String(origGetHeader("content-type") || "").toLowerCase();
    if (!ct.includes("text/event-stream") && !ct.includes("application/json") && !ct.includes("text/json")) {
      return;
    }
    const ce = origGetHeader("content-encoding");
    if (ce && ce !== "identity") {
      origSetHeader("content-encoding", "identity");
    }
    const cc = String(origGetHeader("cache-control") || "");
    if (!/no-transform/i.test(cc)) {
      origSetHeader("cache-control", cc ? cc + ", no-transform" : mode === "sse" ? "no-cache, no-transform" : "no-transform");
    }
    origRemoveHeader("content-length");
    origRemoveHeader("etag");
  }

  res.setHeader = function (name, value) {
    const lower = String(name).toLowerCase();
    if ((mode === "sse" || mode === "json") && (lower === "content-length" || lower === "etag")) {
      return this;
    }
    if ((mode === "sse" || mode === "json") && lower === "content-encoding" && value && value !== "identity") {
      return origSetHeader("content-encoding", "identity");
    }
    return origSetHeader(name, value);
  };

  res.removeHeader = function (name) {
    return origRemoveHeader(name);
  };

  res.flushHeaders = function () {
    detectAndInitMode(origGetHeader("content-type"));
    sanitizeResponseHeaders();
    headersSentToClient = true;
    return origFlushHeaders();
  };

  res.writeHead = function (statusCode, ...rest) {
    let reason;
    let headersObj;
    if (typeof rest[0] === "string") {
      reason = rest[0];
      headersObj = rest[1];
    } else {
      headersObj = rest[0];
    }
    if (statusCode >= 400) {
      mode = "passthrough";
      return reason !== undefined ? origWriteHead(statusCode, reason, headersObj) : origWriteHead(statusCode, headersObj);
    }
    if (headersObj && typeof headersObj === "object") {
      for (const [k, v] of Object.entries(headersObj)) {
        origSetHeader(k, v);
      }
    }
    detectAndInitMode(origGetHeader("content-type"));
    sanitizeResponseHeaders();
    headersSentToClient = true;
    return reason !== undefined ? origWriteHead(statusCode, reason) : origWriteHead(statusCode);
  };

  function toBuffer(chunk, encoding) {
    if (chunk == null) return null;
    if (Buffer.isBuffer(chunk)) return chunk;
    if (ArrayBuffer.isView(chunk)) {
      return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    }
    if (chunk instanceof ArrayBuffer) {
      return Buffer.from(chunk);
    }
    return Buffer.from(String(chunk), typeof encoding === "string" ? encoding : "utf8");
  }

  res.write = function (chunk, encoding, cb) {
    detectAndInitMode(origGetHeader("content-type"));
    if (mode === "passthrough") {
      return origWrite(chunk, encoding, cb);
    }
    if (mode === "sse" || mode === "json") {
      upstreamDecoder.write(toBuffer(chunk, encoding));
      if (typeof encoding === "function") encoding();
      else if (typeof cb === "function") cb();
      return true;
    }
    return origWrite(chunk, encoding, cb);
  };

  res.end = function (chunk, encoding, cb) {
    detectAndInitMode(origGetHeader("content-type"));
    if (mode === "passthrough") {
      return origEnd(chunk, encoding, cb);
    }
    if (mode === "sse" || mode === "json") {
      const buf = toBuffer(chunk, encoding);
      upstreamDecoder.end(buf);
      if (typeof encoding === "function") encoding();
      else if (typeof cb === "function") cb();
      return res;
    }
    return origEnd(chunk, encoding, cb);
  };

  res.on("close", () => {
    stopKeepAlive();
    if (!finished && entryId) {
      finished = true;
      const summary = sseStripper ? sseStripper.getSummary() : null;
      store.finishEntry(entryId, "done", {
        durationMs: Date.now() - startedAt,
        sources: summary ? summary.sources : [],
        answerPreview: summary ? summary.answerPreview : "",
        answerChars: summary ? summary.answerChars : 0,
      });
    }
  });
}

module.exports = {
  isChatCompletionPath,
  createThinkTagStreamFilter,
  stripThinkingFromJson,
  createSseThinkingStripper,
  createThinkingStore,
  renderThinkingDashboardHtml,
  handleThinkingRoute,
  attachThinkingStripperToResponse,
};
