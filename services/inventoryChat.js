/**
 * Inventory chat.
 * The caller supplies the inventory. This module does not read Firestore
 * and does not store the chat or the inventory.
 */

const INVENTORY_CHAR_BUDGET = 80000;
const DESCRIPTION_LIMITS = [400, 120, 0];
const ENTRY_FIELDS = [
  'id',
  'name',
  'parentId',
  'depth',
  'path',
  'description',
  'aiDescription',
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
 * Copy one inventory entry, optionally capping or dropping long descriptions.
 * @param {Object} entry
 * @param {number|null} descriptionLimit - null keeps full text, 0 drops description fields
 * @returns {Object}
 */
function copyEntry(entry, descriptionLimit) {
  if (!entry || typeof entry !== 'object') {
    return {};
  }

  const copy = {};
  for (const key of ENTRY_FIELDS) {
    if (entry[key] === undefined) continue;

    if (key === 'description' || key === 'aiDescription') {
      if (descriptionLimit === 0) continue;
      if (typeof entry[key] === 'string' && descriptionLimit != null && entry[key].length > descriptionLimit) {
        copy[key] = entry[key].slice(0, descriptionLimit);
      } else {
        copy[key] = entry[key];
      }
      continue;
    }

    copy[key] = entry[key];
  }

  return copy;
}

/**
 * Build a compact inventory for the model.
 * Structural fields stay intact. Descriptions are shortened only when the
 * JSON is larger than the character budget.
 * @param {{locations: Array, items: Array}} inventory
 * @returns {{locations: Array, items: Array, descriptionLimit: number|null}}
 */
function compactInventory(inventory) {
  const locations = Array.isArray(inventory.locations) ? inventory.locations : [];
  const items = Array.isArray(inventory.items) ? inventory.items : [];

  const build = (descriptionLimit) => ({
    locations: locations.map((location) => copyEntry(location, descriptionLimit)),
    items: items.map((item) => copyEntry(item, descriptionLimit))
  });

  let descriptionLimit = null;
  let compact = build(descriptionLimit);
  let length = JSON.stringify(compact).length;

  if (length > INVENTORY_CHAR_BUDGET) {
    for (const limit of DESCRIPTION_LIMITS) {
      descriptionLimit = limit;
      compact = build(descriptionLimit);
      length = JSON.stringify(compact).length;
      if (length <= INVENTORY_CHAR_BUDGET) break;
    }
  }

  return { ...compact, descriptionLimit, length };
}

/**
 * @param {string} language
 * @param {{locations: Array, items: Array}} inventory
 * @returns {string}
 */
function buildSystemPrompt(language, inventory) {
  const languageName = language === 'nl' ? 'Dutch' : 'English';
  const lead = language === 'nl' ? 'Ja, je hebt ' : 'Yes, you have ';
  const middle = language === 'nl' ? ' in de ' : ' in the ';
  const end = '.';

  return `You answer questions about one household inventory. Return ONLY a JSON object, no markdown.

Shape:
{
  "segments": [
    {"type": "text", "text": ${JSON.stringify(lead)}, "id": null, "label": null},
    {"type": "item", "text": null, "id": "<exact id from inventory.items>", "label": "<item name>"},
    {"type": "text", "text": ${JSON.stringify(middle)}, "id": null, "label": null},
    {"type": "pakket", "text": null, "id": "<exact id from inventory.locations>", "label": "<location name>"},
    {"type": "text", "text": ${JSON.stringify(end)}, "id": null, "label": null}
  ]
}

Rules:
- Every text segment must be written in ${languageName}.
- The inventory below is the only source. Do not invent items, cabinets, rooms, or places.
- Also answer questions that are not a literal name. Reason about use. "Something to hang a painting" can be a hammer, nails, adhesive hooks, or a drill. For "wine with fish", use food_pairing, wine_type, grape_variety, description, and aiDescription.
- depth 1 = house, 2 = room, 3 = cabinet, higher = box or other container. path is the place from top to bottom, separated by ">". An item without parentId has no fixed place; do not invent one.
- Mention an item only as a segment with type "item" and an id copied from inventory.items. Mention a house, room, cabinet, or box only as type "pakket" with an id copied from inventory.locations. Connecting words are type "text". label is the name the user should see.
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
 * Keep only the fields for each segment type.
 * Unknown item and location ids are reported and left out of segments.
 * Labels are replaced with the inventory name.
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

  for (const segment of parsed.segments) {
    if (!segment || typeof segment !== 'object') {
      throw new Error('Model response has invalid segments');
    }

    if (segment.type === 'text') {
      if (typeof segment.text !== 'string') {
        throw new Error('Model response has invalid segments');
      }
      segments.push({ type: 'text', text: segment.text });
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
 * @param {Object} openai
 * @param {Array} input
 * @returns {Promise<string>}
 */
async function requestModel(openai, input) {
  let response;
  try {
    response = await openai.responses.create({
      model: 'gpt-4o',
      temperature: 0.2,
      input,
      text: {
        format: {
          type: 'json_schema',
          name: 'chat_segments',
          schema: SEGMENT_SCHEMA,
          strict: true
        }
      },
      max_output_tokens: 8000
    });
  } catch (error) {
    console.error('[Chat] OpenAI error:', error);
    throw new Error('Failed to generate chat response');
  }

  return response.output_text || '';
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
 * @returns {Promise<{segments: Array}>}
 */
async function answerInventoryChat({ openai, language, messages, inventory }) {
  const compact = compactInventory(inventory);
  const limitLabel = compact.descriptionLimit === null ? 'full' : String(compact.descriptionLimit);
  console.log(`[Chat] Inventory JSON length ${compact.length}, descriptions ${limitLabel}`);

  const input = [
    {
      role: 'system',
      content: buildSystemPrompt(language, compact)
    },
    ...messages.map((message) => ({
      role: message.role,
      content: message.text
    }))
  ];

  const firstRaw = await requestModel(openai, input);
  const first = interpretModelOutput(firstRaw, inventory);

  if (first.unknownIds.length === 0) {
    return { segments: first.segments };
  }

  console.warn('[Chat] Retrying after unknown ids:', first.unknownIds);
  const secondRaw = await requestModel(openai, [
    ...input,
    { role: 'assistant', content: firstRaw },
    { role: 'user', content: buildRetryMessage(first.unknownIds) }
  ]);
  const second = interpretModelOutput(secondRaw, inventory);

  if (second.unknownIds.length > 0) {
    throw new Error('Model response used ids that are not in the inventory');
  }

  return { segments: second.segments };
}

module.exports = {
  answerInventoryChat,
  compactInventory,
  normalizeChatSegments
};
