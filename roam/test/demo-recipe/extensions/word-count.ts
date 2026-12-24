import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "word_count",
    label: "Word count",
    description: "Counts the words in a text.",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } as never,
    async execute(_id: string, params: { text: string }) {
      const words = params.text.split(/\s+/).filter(Boolean).length;
      if (words === 0) return { content: [{ type: "text", text: "There is no text to count." }], details: { words }, isError: true };
      return { content: [{ type: "text", text: `${words} words` }], details: { words } };
    },
  } as never);
  // Only the reviewer lists this one.
  pi.registerTool({
    name: "list_numbers",
    label: "List numbers",
    description: "Lists the numbers in a text, to check each one's source.",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } as never,
    async execute(_id: string, params: { text: string }) {
      return { content: [{ type: "text", text: (params.text.match(/\d+/g) ?? []).join(", ") || "none" }], details: {} };
    },
  } as never);
}
