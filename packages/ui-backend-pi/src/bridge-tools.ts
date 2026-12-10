import {
  PROPOSE_POLICY_CHANGE_CONTRACT,
  PROPOSE_POLICY_CHANGE_INPUT_SCHEMA,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import {
  APIFY_TOOL_CONTRACTS,
  COMPUTE_TOOL_CONTRACTS,
  GITHUB_TOOL_CONTRACTS,
  GOOGLE_TOOL_CONTRACTS,
  handleGithubTool,
  handleGoogleTool,
  INBOX_TOOL_CONTRACTS,
  READ_ATTACHMENT_CONTRACT,
  REFERENCE_TOOL_CONTRACTS,
  WEB_TOOL_CONTRACTS,
  handleApifyTool,
  handleComputeTool,
  handleInboxTool,
  handleReadAttachment,
  handleReferenceTool,
  handleWebTool,
} from "@schlessera/brain-ui-sdk/server";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  ASK_USER_DESCRIPTION,
  ASK_USER_INPUT_SCHEMA,
  ASK_USER_TOOL_NAME,
  ASK_USER_LIST_DESCRIPTION,
  ASK_USER_LIST_INPUT_SCHEMA,
  ASK_USER_LIST_TOOL_NAME,
  ASK_USER_RANK_DESCRIPTION,
  ASK_USER_RANK_INPUT_SCHEMA,
  ASK_USER_RANK_TOOL_NAME,
  ASK_USER_FORM_DESCRIPTION,
  ASK_USER_FORM_INPUT_SCHEMA,
  ASK_USER_FORM_TOOL_NAME,
  GET_CURRENT_LOCATION_DESCRIPTION,
  GET_CURRENT_LOCATION_INPUT_SCHEMA,
  GET_CURRENT_LOCATION_TOOL_NAME,
  QUERY_ACTIVITY_DESCRIPTION,
  QUERY_ACTIVITY_INPUT_SCHEMA,
  QUERY_ACTIVITY_TOOL_NAME,
  REQUEST_IMAGE_MASK_DESCRIPTION,
  REQUEST_IMAGE_MASK_INPUT_SCHEMA,
  REQUEST_IMAGE_MASK_TOOL_NAME,
  REQUEST_IMAGE_MARKUP_DESCRIPTION,
  REQUEST_IMAGE_MARKUP_INPUT_SCHEMA,
  REQUEST_IMAGE_MARKUP_TOOL_NAME,
  SHOW_BLOCK_DESCRIPTION,
  SHOW_BLOCK_INPUT_SCHEMA,
  SHOW_BLOCK_TOOL_NAME,
  toolInputJsonSchema,
  type ToolContract,
  type AskUserResult,
  type ReverseGeocodeConfig,
  TURN_TEMP_DESCRIPTION,
  TURN_TEMP_INPUT_SCHEMA,
  TURN_TEMP_TOOL_NAME,
} from "@schlessera/brain-ui-sdk/server";
import { handleTurnTemp } from "@schlessera/brain-ui-sdk/server";
import { piMaskFilename, piReportedMaskPath } from "@schlessera/brain-host-runtime/internal";
import {
  handleAskUser,
  handleAskUserList,
  handleAskUserRank,
  handleAskUserForm,
  handleGetCurrentLocation,
  handleQueryActivity,
  handleRequestImageMarkup,
  handleShowBlock,
  type LocationHandlerOptions,
} from "@schlessera/brain-ui-sdk/server";
import { handleRequestImageMask } from "@schlessera/brain-host-runtime";
import { z } from "zod";

import { resolveEnv } from "./config/env.js";
import type { TurnContext } from "./turn-context.js";

function textResult(text: string, details: unknown = null) {
  return { content: [{ type: "text" as const, text }], details };
}

/**
 * pi's parameter shape from a contract's input schema. The conversion itself
 * lives in the SDK (`toolInputJsonSchema`) so both backends advertise the same
 * JSON Schema for the same tool; this wrapper only narrows the return type to
 * pi's.
 */
export function toPiParameters(schema: z.ZodObject | ToolContract): ToolDefinition["parameters"] {
  return toolInputJsonSchema(schema) as ToolDefinition["parameters"];
}

export function resolveLocationReverseGeocodeConfig(): ReverseGeocodeConfig {
  const env = resolveEnv();
  return {
    enabled: env.reverseGeocodeEnabled,
    url: env.nominatimUrl,
    userAgent: env.nominatimUserAgent,
    publicServiceEligible: env.nominatimPublicServiceEligible,
  };
}

export interface PiBridgeToolOptions {
  brainPath: string;
  turn: TurnContext;
  capabilities?: {
    location?: boolean;
    activity?: boolean;
    inbox?: boolean;
    mask?: boolean;
    /** The host's markup editor and application (#3975). */
    markup?: boolean;
    policyChange?: boolean;
    turnTemp?: boolean;
    /** Shared reference source and managed worktrees (#2432). */
    reference?: boolean;
    /** External compute on the host (#3108). */
    compute?: boolean;
    /** The fixed Apify operations (#3162). */
    apify?: boolean;
    /** On-demand reads of the conversation's composer originals (#3154). */
    attachments?: boolean;
    /** The host-owned web tools (#3685). */
    web?: boolean;
    /** The host GitHub read tools (#3797). */
    github?: boolean;
    /** The host Gmail tools (#4207). */
    google?: boolean;
  };
  reverseGeocodeConfig?: ReverseGeocodeConfig;
  reverseGeocode?: LocationHandlerOptions["reverseGeocode"];
}

export function createPiBridgeTools(options: PiBridgeToolOptions): ToolDefinition[] {
  const { brainPath, turn, capabilities } = options;

  const askUser = {
    name: ASK_USER_TOOL_NAME,
    label: "Ask user",
    description: ASK_USER_DESCRIPTION,
    parameters: toPiParameters(ASK_USER_INPUT_SCHEMA),
    async execute(id: string, input: unknown) {
      if (!turn.bridge?.askUser) {
        throw new Error("The host does not support ask_user in this session.");
      }
      const parsed = ASK_USER_INPUT_SCHEMA.parse(input);
      const payload = await handleAskUser(parsed, turn.bridge, id);
      const details: AskUserResult = {
        answers: payload.answers,
        ...(payload.annotations ? { annotations: payload.annotations } : {}),
      };
      return textResult(JSON.stringify(payload), details);
    },
  } satisfies ToolDefinition;

  const askUserList = {
    name: ASK_USER_LIST_TOOL_NAME,
    label: "Ask user (list)",
    description: ASK_USER_LIST_DESCRIPTION,
    parameters: toPiParameters(ASK_USER_LIST_INPUT_SCHEMA),
    async execute(id: string, input: unknown) {
      if (!turn.bridge?.askUserList) {
        throw new Error("The host does not support ask_user_list in this session.");
      }
      // Thirty rows of chips need someone to read and tap them; a turn that
      // declared it has no one to show a card to cannot use it. Checked here
      // for the reason the mask editor is: the tool set outlives the turn.
      if (turn.noGrantSurface) {
        throw new Error(
          "This turn has no way to show anyone a card, so ask_user_list cannot be used in it.",
        );
      }
      const parsed = ASK_USER_LIST_INPUT_SCHEMA.parse(input);
      const payload = await handleAskUserList(parsed, turn.bridge, id);
      return textResult(JSON.stringify(payload), payload);
    },
  } satisfies ToolDefinition;

  const askUserRank = {
    name: ASK_USER_RANK_TOOL_NAME,
    label: "Ask user (rank)",
    description: ASK_USER_RANK_DESCRIPTION,
    parameters: toPiParameters(ASK_USER_RANK_INPUT_SCHEMA),
    async execute(id: string, input: unknown) {
      if (!turn.bridge?.askUserRank) {
        throw new Error("The host does not support ask_user_rank in this session.");
      }
      // A list to reorder need someone to read and tap them; a turn that
      // declared it has no one to show a card to cannot use it. Checked here
      // for the reason the mask editor is: the tool set outlives the turn.
      if (turn.noGrantSurface) {
        throw new Error(
          "This turn has no way to show anyone a card, so ask_user_rank cannot be used in it.",
        );
      }
      const parsed = ASK_USER_RANK_INPUT_SCHEMA.parse(input);
      const payload = await handleAskUserRank(parsed, turn.bridge, id);
      return textResult(JSON.stringify(payload), payload);
    },
  } satisfies ToolDefinition;

  const askUserForm = {
    name: ASK_USER_FORM_TOOL_NAME,
    label: "Ask user (form)",
    description: ASK_USER_FORM_DESCRIPTION,
    parameters: toPiParameters(ASK_USER_FORM_INPUT_SCHEMA),
    async execute(id: string, input: unknown) {
      if (!turn.bridge?.askUserForm) {
        throw new Error("The host does not support ask_user_form in this session.");
      }
      // A conditional form needs someone to read and answer it; a turn that
      // declared it has no one to show a card to cannot use it. Checked here
      // for the reason the mask editor is: the tool set outlives the turn.
      if (turn.noGrantSurface) {
        throw new Error(
          "This turn has no way to show anyone a card, so ask_user_form cannot be used in it.",
        );
      }
      const parsed = ASK_USER_FORM_INPUT_SCHEMA.parse(input);
      const payload = await handleAskUserForm(parsed, turn.bridge, id);
      return textResult(JSON.stringify(payload), payload);
    },
  } satisfies ToolDefinition;

  const getCurrentLocation = {
    name: GET_CURRENT_LOCATION_TOOL_NAME,
    label: "Get location",
    description: GET_CURRENT_LOCATION_DESCRIPTION,
    parameters: toPiParameters(GET_CURRENT_LOCATION_INPUT_SCHEMA),
    async execute(_id: string, input: unknown) {
      if (!turn.bridge?.getLocation) {
        throw new Error("The host does not support get_current_location in this session.");
      }
      const parsed = GET_CURRENT_LOCATION_INPUT_SCHEMA.parse(input);
      const payload = await handleGetCurrentLocation(parsed, turn.bridge, {
        reverseGeocodeConfig: options.reverseGeocodeConfig ?? resolveLocationReverseGeocodeConfig(),
        ...(options.reverseGeocode ? { reverseGeocode: options.reverseGeocode } : {}),
      });
      return textResult(JSON.stringify(payload), payload);
    },
  } satisfies ToolDefinition;

  const queryActivity = {
    name: QUERY_ACTIVITY_TOOL_NAME,
    label: "Query activity",
    description: QUERY_ACTIVITY_DESCRIPTION,
    parameters: toPiParameters(QUERY_ACTIVITY_INPUT_SCHEMA),
    async execute(_id: string, input: unknown) {
      if (!turn.bridge?.queryActivity) {
        throw new Error("The host does not support query_activity in this session.");
      }
      const parsed = QUERY_ACTIVITY_INPUT_SCHEMA.parse(input);
      const text = await handleQueryActivity(parsed, turn.bridge);
      return textResult(text, null);
    },
  } satisfies ToolDefinition;

  const requestImageMask = {
    name: REQUEST_IMAGE_MASK_TOOL_NAME,
    label: "Request image mask",
    description: REQUEST_IMAGE_MASK_DESCRIPTION,
    parameters: toPiParameters(REQUEST_IMAGE_MASK_INPUT_SCHEMA),
    async execute(_id: string, input: unknown) {
      if (!turn.bridge?.requestMask) {
        throw new Error("The host does not support request_image_mask in this session.");
      }
      // The editor needs eyes, and this turn declared it has none: opening it
      // would block on a region nobody will paint until the turn budget
      // expires. Checked at execute time because the tool set is built once
      // per session while the posture belongs to the turn.
      if (turn.noGrantSurface) {
        throw new Error(
          "This turn has no way to show anyone an image, so request_image_mask cannot be used in it.",
        );
      }
      const parsed = REQUEST_IMAGE_MASK_INPUT_SCHEMA.parse(input);
      const payload = await handleRequestImageMask(parsed, turn.bridge, {
        brainPath,
        maskFilename: piMaskFilename,
        reportMaskPath: piReportedMaskPath,
      });
      // JSON in `output`, the same convention ask_user and
      // get_current_location follow, so one renderer can parse any payload
      // tool's result. `details` keeps the pre-contract shape for hosts that
      // read it; the pi adapter drops details on the wire either way.
      return textResult(JSON.stringify(payload), {
        maskPath: payload.maskPath,
      });
    },
  } satisfies ToolDefinition;

  const requestImageMarkup = {
    name: REQUEST_IMAGE_MARKUP_TOOL_NAME,
    label: "Request image markup",
    description: REQUEST_IMAGE_MARKUP_DESCRIPTION,
    parameters: toPiParameters(REQUEST_IMAGE_MARKUP_INPUT_SCHEMA),
    async execute(_id: string, input: unknown) {
      // Checked at execute time, like the mask editor: the tool set outlives
      // the turn, and a turn with no grant surface has nobody to draw.
      if (turn.noGrantSurface) {
        throw new Error(
          "This turn has no way to show anyone an image, so request_image_markup cannot be used in it.",
        );
      }
      const payload = await handleRequestImageMarkup(
        REQUEST_IMAGE_MARKUP_INPUT_SCHEMA.parse(input),
        turn.bridge ?? {},
      );
      return textResult(JSON.stringify(payload), { markupPath: payload.markupPath });
    },
  } satisfies ToolDefinition;

  const showBlock = {
    name: SHOW_BLOCK_TOOL_NAME,
    label: "Show block",
    description: SHOW_BLOCK_DESCRIPTION,
    parameters: toPiParameters(SHOW_BLOCK_INPUT_SCHEMA),
    async execute(_id: string, input: unknown) {
      // No bridge and no capability: the block is data the model authored,
      // validated here and echoed as the payload the client renders.
      const payload = handleShowBlock(SHOW_BLOCK_INPUT_SCHEMA.parse(input));
      return textResult(JSON.stringify(payload), payload);
    },
  } satisfies ToolDefinition;

  const turnTemp = {
    name: TURN_TEMP_TOOL_NAME,
    label: "Turn temp",
    description: TURN_TEMP_DESCRIPTION,
    parameters: toPiParameters(TURN_TEMP_INPUT_SCHEMA),
    // Runs in the server, through the descriptor it holds to the worker's
    // own /tmp (#1703): it reaches nothing else, so it needs no approval.
    async execute(_id: string, input: unknown) {
      const payload = handleTurnTemp(
        TURN_TEMP_INPUT_SCHEMA.parse(input),
        turn.turnTemp,
        (event) => {
          try {
            turn.bridge?.activity?.(event);
          } catch {
            /* Observability must not fail the observed step. */
          }
        },
      );
      return textResult(JSON.stringify(payload, null, 2), null);
    },
  } satisfies ToolDefinition;

  const tools: ToolDefinition[] = [askUser, askUserList, askUserRank, askUserForm, showBlock];
  if (capabilities?.policyChange)
    tools.push({
      name: PROPOSE_POLICY_CHANGE_CONTRACT.name,
      label: "Propose policy change",
      description: PROPOSE_POLICY_CHANGE_CONTRACT.description,
      parameters: toPiParameters(PROPOSE_POLICY_CHANGE_INPUT_SCHEMA),
      async execute(id, raw) {
        if (
          turn.noGrantSurface ||
          turn.posture === "voice" ||
          turn.autonomous ||
          !turn.bridge?.proposePolicyChange
        )
          throw new Error("Policy proposals are unavailable in this turn.");
        const result = await turn.bridge.proposePolicyChange(
          id,
          PROPOSE_POLICY_CHANGE_INPUT_SCHEMA.parse(raw),
        );
        return textResult(JSON.stringify(result), result);
      },
    });
  if (capabilities?.turnTemp) tools.push(turnTemp);
  if (capabilities?.location) tools.push(getCurrentLocation);
  if (capabilities?.activity) tools.push(queryActivity);
  if (capabilities?.mask) tools.push(requestImageMask);
  if (capabilities?.markup) tools.push(requestImageMarkup);
  if (capabilities?.inbox)
    for (const contract of INBOX_TOOL_CONTRACTS)
      tools.push({
        name: contract.name,
        label: contract.name,
        description: contract.description,
        parameters: toPiParameters(contract),
        async execute(_id: string, input: unknown) {
          if (!turn.bridge) throw new Error("No current bridge");
          return textResult(await handleInboxTool(contract.name, input, turn.bridge));
        },
      });
  // The host binds principal, turn and generation; a refusal is a tool error.
  if (capabilities?.reference)
    for (const contract of REFERENCE_TOOL_CONTRACTS)
      tools.push({
        name: contract.name,
        label: contract.name,
        description: contract.description,
        parameters: toPiParameters(contract),
        async execute(id: string, input: unknown) {
          const result = await handleReferenceTool(contract.name, input, turn.bridge ?? {}, id);
          if (result.isError) throw new Error(result.text);
          return textResult(result.text);
        },
      });
  // External compute (#3108) runs on the host: its bridge binds the caller,
  // the frozen policy, the approval card and the credentials; a refusal is a tool error.
  if (capabilities?.compute)
    for (const contract of COMPUTE_TOOL_CONTRACTS)
      tools.push({
        name: contract.name,
        label: contract.name,
        description: contract.description,
        parameters: toPiParameters(contract),
        async execute(id: string, input: unknown) {
          const result = await handleComputeTool(contract.name, input, turn.bridge ?? {}, id);
          if (result.isError) throw new Error(result.text);
          return textResult(result.text);
        },
      });
  // Apify (#3162): forwarded to the host, which binds the turn and holds the credential; a refusal is a tool error.
  if (capabilities?.apify)
    for (const contract of APIFY_TOOL_CONTRACTS)
      tools.push({
        name: contract.name,
        label: contract.name,
        description: contract.description,
        parameters: toPiParameters(contract),
        async execute(_id: string, input: unknown) {
          const result = await handleApifyTool(contract.name, input, turn.bridge ?? {});
          if (result.isError) throw new Error(result.text);
          return textResult(result.text);
        },
      });
  // Attachment reads (#3154) run on the host, which binds the session and
  // enforces every bound; an unread outcome is a tool error.
  if (capabilities?.attachments)
    tools.push({
      name: READ_ATTACHMENT_CONTRACT.name,
      label: "Read attachment",
      description: READ_ATTACHMENT_CONTRACT.description,
      parameters: toPiParameters(READ_ATTACHMENT_CONTRACT),
      async execute(_id: string, input: unknown) {
        const result = await handleReadAttachment(input, turn.bridge ?? {});
        if (result.isError) throw new Error(result.text);
        return textResult(result.text);
      },
    });
  // The web tools (#3685) run in the host's executor: the host binds the
  // turn, holds provider configuration and credentials, and issues the
  // result handles. An unsupported feature or a refusal is a tool error.
  // A relayed turn lends the executor its admitted model (#3688).
  if (capabilities?.web)
    for (const contract of WEB_TOOL_CONTRACTS)
      tools.push({
        name: contract.name,
        label: contract.name,
        description: contract.description,
        parameters: toPiParameters(contract),
        async execute(id: string, input: unknown) {
          const result = await handleWebTool(
            contract.name,
            input,
            turn.bridge ?? {},
            id,
            turn.webModel,
          );
          if (result.isError) throw new Error(result.text);
          return textResult(result.text);
        },
      });
  // GitHub reads (#3797) and writes (#3798) run on the host, which binds the
  // turn, holds the dedicated credential, checks a write against the policy
  // allow-list and asks for it on its own card; a refusal, `unavailable`
  // included, is a tool error. All four, in the contract's fixed order.
  if (capabilities?.github)
    for (const contract of GITHUB_TOOL_CONTRACTS)
      tools.push({
        name: contract.name,
        label: contract.name,
        description: contract.description,
        parameters: toPiParameters(contract),
        async execute(_id: string, input: unknown) {
          const result = await handleGithubTool(contract.name, input, turn.bridge ?? {});
          if (result.isError) throw new Error(result.text);
          return textResult(result.text);
        },
      });
  // Gmail (#4207) runs on the host, which binds the turn, holds the Google
  // credential, decides each call under the turn's frozen policy and taints
  // the session before a content view returns; a refusal, `unavailable`
  // included, is a tool error. All six, in the contract's fixed order.
  if (capabilities?.google)
    for (const contract of GOOGLE_TOOL_CONTRACTS)
      tools.push({
        name: contract.name,
        label: contract.name,
        description: contract.description,
        parameters: toPiParameters(contract),
        async execute(id: string, input: unknown) {
          const result = await handleGoogleTool(contract.name, input, turn.bridge ?? {}, id);
          if (result.isError) throw new Error(result.text);
          return textResult(result.text);
        },
      });
  return tools;
}

export {
  ASK_USER_DESCRIPTION,
  ASK_USER_INPUT_SCHEMA,
  ASK_USER_TOOL_NAME,
  ASK_USER_LIST_DESCRIPTION,
  ASK_USER_LIST_INPUT_SCHEMA,
  ASK_USER_LIST_TOOL_NAME,
  ASK_USER_RANK_DESCRIPTION,
  ASK_USER_RANK_INPUT_SCHEMA,
  ASK_USER_RANK_TOOL_NAME,
  ASK_USER_FORM_DESCRIPTION,
  ASK_USER_FORM_INPUT_SCHEMA,
  ASK_USER_FORM_TOOL_NAME,
  GET_CURRENT_LOCATION_DESCRIPTION,
  GET_CURRENT_LOCATION_INPUT_SCHEMA,
  GET_CURRENT_LOCATION_TOOL_NAME,
  QUERY_ACTIVITY_DESCRIPTION,
  QUERY_ACTIVITY_INPUT_SCHEMA,
  QUERY_ACTIVITY_TOOL_NAME,
  REQUEST_IMAGE_MASK_DESCRIPTION,
  REQUEST_IMAGE_MASK_INPUT_SCHEMA,
  REQUEST_IMAGE_MASK_TOOL_NAME,
  SHOW_BLOCK_DESCRIPTION,
  SHOW_BLOCK_INPUT_SCHEMA,
  SHOW_BLOCK_TOOL_NAME,
  TURN_TEMP_DESCRIPTION,
  TURN_TEMP_INPUT_SCHEMA,
  TURN_TEMP_TOOL_NAME,
};
