/**
 * Inventory chat.
 * The caller supplies the inventory. This module does not read Firestore
 * and does not store the chat or the inventory.
 */

const CHAT_MODEL = 'gpt-6-luna';
const ENTRY_FIELDS = [
  'id',
  'name',
  'parentId',
  'depth',
  'path',
  'quantity',
  'tags',
  'collectorCategory',
  'collectorData'
];

const SEGMENT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['segments'],
  properties: {
    segments: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'text', 'id', 'label'],
        properties: {
          type: { type: 'string', enum: ['text', 'item', 'pakket'] },
          text: { type: ['string', 'null'] },
          id: { type: ['string', 'null'] },
          label: { type: ['string', 'null'] }
        }
      }
    }
  }
};

/**
 * Copy the inventory fields the model is allowed to see.
 * @param {Object} entry
 * @returns {Object}
 */
function copyEntry(entry) {
  if (!entry || typeof entry !== 'object') {
    return {};
  }

  const copy = {};
  for (const key of ENTRY_FIELDS) {
    if (entry[key] !== undefined) copy[key] = entry[key];
  }
  return copy;
}

/**
 * Inventory sent to the model, without description or aiDescription.
 * @param {{locations: Array, items: Array}} inventory
 * @returns {{locations: Array, items: Array, length: number}}
 */
function compactInventory(inventory) {
  const locations = (Array.isArray(inventory.locations) ? inventory.locations : []).map(copyEntry);
  const items = (Array.isArray(inventory.items) ? inventory.items : []).map(copyEntry);
  const compact = { locations, items };

  return { ...compact, length: JSON.stringify(compact).length };
}

/**
 * @param {string} language
 * @param {{locations: Array, items: Array}} inventory
 * @returns {string}
 */
function buildSystemPrompt(language, inventory) {
  const languageName = language === 'nl' ? 'Dutch' : 'English';
  const lead = language === 'nl' ? 'Ja. Gebruik ' : 'Yes. Use ';
  const between = language === 'nl' ? ' en ' : ' and ';
  const place = language === 'nl' ? '. Beide liggen in ' : '. Both are in ';
  const close = language === 'nl'
    ? '. Spijkers of haakjes ontbreken, dus dit is niet genoeg om een schilderij op te hangen.'
    : '. Nails or hooks are missing, so this is not enough to hang a painting.';

  return `You answer questions about one household inventory. Return ONLY a JSON object, no markdown.

Shape, for a task that needs more than one item:
{
  "segments": [
    {"type": "text", "text": ${JSON.stringify(lead)}, "id": null, "label": null},
    {"type": "item", "text": null, "id": "<exact id from inventory.items>", "label": "<item name>"},
    {"type": "text", "text": ${JSON.stringify(between)}, "id": null, "label": null},
    {"type": "item", "text": null, "id": "<exact id from inventory.items>", "label": "<item name>"},
    {"type": "text", "text": ${JSON.stringify(place)}, "id": null, "label": null},
    {"type": "pakket", "text": null, "id": "<exact id from inventory.locations>", "label": "<location name>"},
    {"type": "text", "text": ${JSON.stringify(close)}, "id": null, "label": null}
  ]
}

Rules:
- Every text segment must be written in ${languageName}.
- The inventory below is the only source. Do not invent items, cabinets, rooms, or places.
- Also answer questions that are not a literal name. Reason about use from name, tags, and collectorData. For "wine with fish", use food_pairing, wine_type, and grape_variety.
- A practical task needs the whole set, not the first match. "Something to hang a painting" is not answered by a hammer alone: also look for nails, screws, plugs, adhesive hooks, or a drill. Mention every inventory item that is part of doing the task, each as its own item segment. If a necessary part is missing, say so in a final text segment and do not pretend the found items are enough.
- When several alternatives exist, mention the ones that are actually in the inventory (hammer plus nails, or adhesive hooks). Do not mention a missing alternative as if it were there.
- The label is the full visible name and is shown as its own chip. Never put a determiner or an adjective in the text segment that modifies the next item or location. Do not end a text segment with "een", "de", "het", "'t", "a", "an", or "the" when an item or pakket follows. Write "Gebruik " plus the name plus " in " plus the place, so it reads "Gebruik Hamer in Klein schuivenkastje", never "Gebruik een hamer in de klein schuivenkastje".
- depth 1 = house, 2 = room, 3 = cabinet, higher = box or other container. path is the place from top to bottom, separated by ">". An item without parentId has no fixed place; do not invent one.
- Items in the same place: list the items, then one pakket. Items in different places: give each item its own pakket.
- Mention an item only as type "item" with an id copied from inventory.items. Mention a house, room, cabinet, or box only as type "pakket" with an id copied from inventory.locations. Connecting words are type "text".
- Never use an id that is not in the inventory. Copy ids exactly.
- For type "text", put the words in text and set id and label to null.
- For type "item" or "pakket", set text to null and set id and label.
- Do not repeat an item or location name inside a text segment when that item or location already has its own segment.
- If nothing fits, say so honestly in a text segment and do not invent ids.
- segments must contain at least one segment.

Inventory:
${JSON.stringify({ locations: inventory.locations, items: inventory.items })}`;
}

/**
 * @param {Array<string|null>} unknownIds
 * @returns {string}
 */
function buildRetryMessage(unknownIds) {
  const listed = unknownIds.map((id) => JSON.stringify(id)).join(', ');
  return `Your previous answer used these ids that are not in the inventory: ${listed}. Answer again. Use only ids copied from inventory.items or inventory.locations. Do not invent ids. If nothing fits, use only text segments and say so honestly. Return the same JSON object.`;
}

/**
 * @param {Array} entries
 * @returns {Map<string, Object>}
 */
function indexById(entries) {
  const byId = new Map();
  for (const entry of entries) {
    if (entry && typeof entry === 'object' && entry.id !== undefined && entry.id !== null && entry.id !== '') {
      byId.set(String(entry.id), entry);
    }
  }
  return byId;
}

/**
 * @param {string} content
 * @returns {Object}
 */
function parseSegmentsJson(content) {
  const contentClean = String(content || '')
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .trim();

  if (!contentClean) {
    throw new Error('Model response is not valid JSON');
  }

  try {
    return JSON.parse(contentClean);
  } catch (error) {
    const jsonMatch = contentClean.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      throw new Error('Model response is not valid JSON');
    }
    try {
      return JSON.parse(jsonMatch[0]);
    } catch (innerError) {
      throw new Error('Model response is not valid JSON');
    }
  }
}

/**
 * Drop a determiner that would have to agree with the next chip.
 * "in de " before a location becomes "in ".
 * @param {string} text
 * @returns {string}
 */
function stripTrailingArticle(text) {
  const match = text.match(/(?:^|\s)(?:een|de|het|'t|’t|an|the|a)\s*$/i);
  if (!match) return text;
  const kept = text.slice(0, match.index).trimEnd();
  if (!kept) return '';
  return `${kept} `;
}

/**
 * Keep only the fields for each segment type.
 * Unknown item and location ids are reported and left out of segments.
 * Labels are replaced with the inventory name.
 * A determiner at the end of a text segment is removed when an item or location follows.
 * @param {Object} parsed
 * @param {{locations: Array, items: Array}} inventory
 * @returns {{segments: Array, unknownIds: Array}}
 */
function normalizeChatSegments(parsed, inventory) {
  if (!parsed || !Array.isArray(parsed.segments)) {
    throw new Error('Model response is not valid JSON');
  }

  const itemsById = indexById(inventory.items || []);
  const locationsById = indexById(inventory.locations || []);
  const segments = [];
  const unknownIds = [];
  const seenUnknown = new Set();

  for (let index = 0; index < parsed.segments.length; index += 1) {
    const segment = parsed.segments[index];
    if (!segment || typeof segment !== 'object') {
      throw new Error('Model response has invalid segments');
    }

    if (segment.type === 'text') {
      if (typeof segment.text !== 'string') {
        throw new Error('Model response has invalid segments');
      }
      const next = parsed.segments[index + 1];
      const text = next && (next.type === 'item' || next.type === 'pakket')
        ? stripTrailingArticle(segment.text)
        : segment.text;
      if (text === '') continue;
      segments.push({ type: 'text', text });
      continue;
    }

    if (segment.type !== 'item' && segment.type !== 'pakket') {
      throw new Error('Model response has invalid segments');
    }

    const rawId = segment.id;
    const lookupId = rawId === null || rawId === undefined ? '' : String(rawId);
    const source = segment.type === 'item' ? itemsById : locationsById;
    const entry = lookupId ? source.get(lookupId) : undefined;

    if (!entry) {
      const unknownKey = lookupId || 'null';
      if (!seenUnknown.has(unknownKey)) {
        seenUnknown.add(unknownKey);
        unknownIds.push(lookupId || null);
      }
      continue;
    }

    const label = entry.name === undefined || entry.name === null ? '' : String(entry.name);
    segments.push({
      type: segment.type,
      id: entry.id,
      label
    });
  }

  return { segments, unknownIds };
}

/**
 * Same field names as the photo endpoints, plus reasoning and cache counts.
 * @param {Object} response
 * @returns {Object}
 */
function readTokenUsage(response) {
  const usage = response?.usage || {};
  const inputTokens = usage.input_tokens || usage.prompt_tokens || 0;
  const outputTokens = usage.output_tokens || usage.completion_tokens || 0;
  const totalTokens = usage.total_tokens || (inputTokens + outputTokens);

  return {
    prompt_tokens: inputTokens,
    completion_tokens: outputTokens,
    total_tokens: totalTokens,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    reasoning_tokens: usage.output_tokens_details?.reasoning_tokens || 0,
    cached_tokens: usage.input_tokens_details?.cached_tokens || 0
  };
}

/**
 * @param {Object} left
 * @param {Object} right
 * @returns {Object}
 */
function addTokenUsage(left, right) {
  return {
    prompt_tokens: left.prompt_tokens + right.prompt_tokens,
    completion_tokens: left.completion_tokens + right.completion_tokens,
    total_tokens: left.total_tokens + right.total_tokens,
    input_tokens: left.input_tokens + right.input_tokens,
    output_tokens: left.output_tokens + right.output_tokens,
    reasoning_tokens: left.reasoning_tokens + right.reasoning_tokens,
    cached_tokens: left.cached_tokens + right.cached_tokens
  };
}

/**
 * @param {Array<Object>} usages
 * @returns {Object}
 */
function sumTokenUsage(usages) {
  return usages.reduce((total, usage) => addTokenUsage(total, usage), {
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
    cached_tokens: 0
  });
}

/**
 * @param {Array} messages
 * @returns {Array}
 */
function toChatInput(messages) {
  return messages.map((message) => ({
    role: message.role,
    content: message.text
  }));
}

/**
 * Keep the provider reason and strip any key material.
 * @param {Error} error
 * @returns {string}
 */
function chatErrorMessage(error) {
  if (error?.code === 'invalid_api_key' || error?.error?.code === 'invalid_api_key') {
    return 'Incorrect API key';
  }

  const apiMessage = error?.error?.message || error?.message || '';
  if (typeof apiMessage === 'string' && apiMessage.trim()) {
    const withoutSecrets = apiMessage.replace(/sk-[A-Za-z0-9_-]+/g, '').trim();
    if (withoutSecrets) return withoutSecrets;
  }

  return 'Failed to generate chat response';
}

/**
 * @param {Object} openai
 * @param {{model: string, reasoningEffort: string, input: Array, schemaName: string, schema: Object, maxOutputTokens: number, cacheCatalog: boolean}} options
 * @returns {Promise<{text: string, usage: Object}>}
 */
async function requestModel(openai, options) {
  const body = {
    model: options.model,
    reasoning: { effort: options.reasoningEffort },
    input: options.input,
    text: {
      format: {
        type: 'json_schema',
        name: options.schemaName,
        schema: options.schema,
        strict: true
      }
    },
    max_output_tokens: options.maxOutputTokens
  };

  let response;
  try {
    response = await openai.responses.create(body);
  } catch (error) {
    console.error('[Chat] OpenAI error:', error);
    throw new Error(chatErrorMessage(error));
  }

  const usage = readTokenUsage(response);
  console.log(`[Chat] ${options.model} token usage:`, usage);
  return {
    text: response.output_text || '',
    usage
  };
}

/**
 * @param {string} raw
 * @param {{locations: Array, items: Array}} inventory
 * @returns {{segments: Array, unknownIds: Array}}
 */
function interpretModelOutput(raw, inventory) {
  const parsed = parseSegmentsJson(raw);
  const normalized = normalizeChatSegments(parsed, inventory);
  if (normalized.unknownIds.length === 0 && normalized.segments.length === 0) {
    throw new Error('Model response has no segments');
  }
  return normalized;
}

/**
 * Ask the inventory model and return cleaned segments.
 * @param {{openai: Object, language: string, messages: Array, inventory: Object}} params
 * @returns {Promise<{segments: Array, model: string, token_usage: Object}>}
 */
async function answerInventoryChat({ openai, language, messages, inventory }) {
  const compact = compactInventory(inventory);
  console.log(`[Chat] model ${CHAT_MODEL}, inventory JSON length ${compact.length}`);

  const answerInventory = { locations: compact.locations, items: compact.items };
  const input = [
    {
      role: 'system',
      content: buildSystemPrompt(language, answerInventory)
    },
    ...toChatInput(messages)
  ];
  const usages = [];

  const firstResponse = await requestModel(openai, {
    model: CHAT_MODEL,
    reasoningEffort: 'medium',
    schemaName: 'chat_segments',
    schema: SEGMENT_SCHEMA,
    maxOutputTokens: 16000,
    input
  });
  usages.push(firstResponse.usage);
  const first = interpretModelOutput(firstResponse.text, answerInventory);

  if (first.unknownIds.length === 0) {
    return {
      segments: first.segments,
      model: CHAT_MODEL,
      token_usage: sumTokenUsage(usages)
    };
  }

  console.warn('[Chat] Retrying after unknown ids:', first.unknownIds);
  const secondResponse = await requestModel(openai, {
    model: CHAT_MODEL,
    reasoningEffort: 'medium',
    schemaName: 'chat_segments',
    schema: SEGMENT_SCHEMA,
    maxOutputTokens: 16000,
    input: [
      ...input,
      { role: 'assistant', content: firstResponse.text },
      { role: 'user', content: buildRetryMessage(first.unknownIds) }
    ]
  });
  usages.push(secondResponse.usage);
  const second = interpretModelOutput(secondResponse.text, answerInventory);

  if (second.unknownIds.length > 0) {
    throw new Error('Model response used ids that are not in the inventory');
  }

  return {
    segments: second.segments,
    model: CHAT_MODEL,
    token_usage: sumTokenUsage(usages)
  };
}

module.exports = {
  answerInventoryChat,
  compactInventory,
  normalizeChatSegments
};
