/**
 * The inline dashboard-chat creation tool declarations (create_aiflow,
 * create_agent). Split out of inline-turn.ts so the live-AI e2e replay
 * declares the exact production descriptions, not paraphrases, while
 * inline-turn stays the production consumer.
 */

import type { GeminiFunctionDeclaration } from "@/lib/gemini-chat";

export const CREATION_TOOLS: GeminiFunctionDeclaration[] = [
  {
    name: "create_aiflow",
    description:
      "Draft a new AiFlow automation from a plain-English description. Use ONLY when the owner asks to create/build an automation, workflow, or AiFlow. Write a complete, specific description including: what starts it (an inbound text, an email, a webhook lead, a schedule, a contact birthday, a tag being added or removed, a contact being created, or a calendar event being created, starting, ending, or canceled), every step in order (including any goal step that should jump the run ahead when its event happens), and any exact message wording the owner gave. A birthday trigger needs the birthday saved on the contact. The platform compiles and validates it into a draft the owner reviews in the AiFlows builder, it is NOT activated automatically.",
    parameters: {
      type: "object",
      properties: {
        description: {
          type: "string",
          description: "Complete plain-English automation spec (trigger + ordered steps + exact wording)."
        }
      },
      required: ["description"]
    }
  },
  {
    name: "create_agent",
    description:
      "Draft a new reusable Agent: a saved instruction set the owner runs repeatedly against attachments (PDF/text/markdown/CSV) to get the same kind of output every time, e.g. 'turn an intake form into a clean client summary'. Use ONLY when the owner asks to create a reusable document task/agent. The draft opens pre-filled in the Agents editor for the owner to review and save, it is NOT saved automatically.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short agent name, e.g. 'Intake form summarizer'." },
        instructions: {
          type: "string",
          description: "The reusable instructions applied to each attachment."
        },
        output_format: {
          type: "string",
          enum: ["markdown", "same_as_input", "pdf", "docx"],
          description:
            "markdown (default, works for everything), same_as_input (CSV in → CSV out), pdf (typeset PDF file), or docx (typeset Word file)."
        }
      },
      required: ["name", "instructions"]
    }
  }
];
