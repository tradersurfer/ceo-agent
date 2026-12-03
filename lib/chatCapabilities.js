/**
 * Which resolved provider clients accept OpenAI-style multimodal array
 * content (`[{type:'text'}, {type:'image_url'}]`) -- issue #145.
 *
 * OpenCode Zen forwards `messages` verbatim to a text-only endpoint that
 * answers 400 to array content (verified live), so it is excluded. Every
 * other client here (OpenRouter and the direct Anthropic/OpenAI/Google/xAI
 * clients) normalises onto the OpenAI-compatible shape. Whether the chosen
 * *model* is vision-capable is still the provider's call; this only stops
 * sending a shape a client is known to reject.
 * @param {object} client The client resolveClientForModel() picked.
 * @param {{openCodeZenClient?: object}} known Singleton clients to compare against.
 * @returns {boolean}
 */
function clientAcceptsImageParts(client, { openCodeZenClient } = {}) {
  if (!client) return false;
  if (openCodeZenClient && client === openCodeZenClient) return false;
  if (client.acceptsImageParts === false) return false;
  return true;
}

module.exports = { clientAcceptsImageParts };
