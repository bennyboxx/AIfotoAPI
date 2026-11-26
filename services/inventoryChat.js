/**
 * Inventory chat.
 * The caller supplies the inventory. This module does not read Firestore
 * and does not store the chat or the inventory.
 */

const CHAT_MODEL = 'gpt-6.2-sol';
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
- Also answer questions that are not a literal name. Reason about use. For "wine with fish", use food_pairing, wine_type, grape_variety, description, and aiDescription.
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
 * @param {Object} openai
 * @param {Array} input
 * @returns {Promise<string>}
 */
async function requestModel(openai, input) {
  let response;
  try {
    response = await openai.responses.create({
      model: CHAT_MODEL,
      reasoning: { effort: 'medium' },
      input,
      text: {
        format: {
          type: 'json_schema',
          name: 'chat_segments',
          schema: SEGMENT_SCHEMA,
          strict: true
        }
      },
      max_output_tokens: 16000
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
  console.log(`[Chat] model ${CHAT_MODEL}, inventory JSON length ${compact.length}, descriptions ${limitLabel}`);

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
