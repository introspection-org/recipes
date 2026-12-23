import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "word_count",
    label: "Word count",
    description: "Counts the words in a text.",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } as never,
    async execute(_id: string, params: { text: string }) {
      const words = params.text.split(/\s+/).filter(Boolean).length;
      return { content: [{ type: "text", text: `${words} words` }], details: { words } };
    },
  } as never);
}
