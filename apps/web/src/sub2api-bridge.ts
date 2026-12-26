import type { ChannelModel, ModelChannel, ModelGroup } from "@infinite-canvas/shared/channels";
import { SUB2API_PARENT_ORIGIN } from "@/constant/runtime-config";
import { channels } from "@workbench/services/channels/runtime";
import { detectChannelModel } from "@workbench/lib/model-utils";
import {
    createModelChannel,
    createModelGroup,
    normalizeChannelModels,
    updateChannels,
    useConfigStore,
} from "@workbench/stores/use-config-store";

const SUB2API_CHANNEL_ID = "sub2api";
const SUB2API_GROUP_ID = "sub2api-main";
const SUB2API_CHANNEL_NAME = "Sub2API";
const SUB2API_GROUP_NAME = "Sub2API";

type BridgeMessage = {
    type?: string;
    baseUrl?: string;
    apiKey?: string;
    keyId?: number;
    keyName?: string;
    requestId?: string;
};

let parentOrigin = "";
let configureGeneration = 0;
let configureAbort: AbortController | null = null;

function normalizeOrigin(raw: string): string {
    const trimmed = raw.trim().replace(/\/+$/, "");
    if (!trimmed) return "";
    try {
        return new URL(trimmed).origin;
    } catch {
        return trimmed;
    }
}

function postToParent(payload: Record<string, unknown>) {
    if (!parentOrigin || typeof window === "undefined" || window.parent === window) return;
    window.parent.postMessage(payload, parentOrigin);
}

function postError(message: string, requestId?: string) {
    postToParent({ type: "sub2api:error", message, requestId });
}

function postReady() {
    postToParent({ type: "sub2api:ready" });
}

function normalizeBaseUrl(raw: string): string | null {
    const value = raw.trim();
    if (!value) return window.location.origin;
    try {
        const parsed = new URL(value);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
        return value.replace(/\/+$/, "");
    } catch {
        return null;
    }
}

async function handleConfigure(data: BridgeMessage) {
    const requestId = typeof data.requestId === "string" ? data.requestId : undefined;
    const generation = ++configureGeneration;
    configureAbort?.abort();
    const controller = new AbortController();
    configureAbort = controller;

    const apiKey = typeof data.apiKey === "string" ? data.apiKey.trim() : "";
    if (!apiKey) {
        postError("缺少 API Key", requestId);
        return;
    }
    const baseUrl = normalizeBaseUrl(typeof data.baseUrl === "string" ? data.baseUrl : "");
    if (!baseUrl) {
        postError("无效的渠道服务地址", requestId);
        return;
    }

    const currentChannels = useConfigStore.getState().config.channels;
    const existing = currentChannels.find((channel) => channel.id === SUB2API_CHANNEL_ID);
    const existingGroup = existing?.groups.find((group) => group.id === SUB2API_GROUP_ID);
    const otherGroups = existing?.groups.filter((group) => group.id !== SUB2API_GROUP_ID) ?? [];

    const channelBase = existing ?? createModelChannel({ id: SUB2API_CHANNEL_ID, name: SUB2API_CHANNEL_NAME, baseUrl });
    const groupFetch: ModelGroup = existingGroup
        ? { ...existingGroup, apiKey, hasApiKey: false }
        : createModelGroup({ id: SUB2API_GROUP_ID, name: SUB2API_GROUP_NAME, apiKey, hasApiKey: false });

    const fetchChannel: ModelChannel = {
        ...channelBase,
        id: SUB2API_CHANNEL_ID,
        name: SUB2API_CHANNEL_NAME,
        baseUrl,
        groups: [groupFetch],
    };

    let names: string[];
    try {
        const fetched = await channels.listModels(fetchChannel, groupFetch, "openai", controller.signal);
        names = [...new Set(fetched.map((name) => name.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    } catch (error) {
        if (controller.signal.aborted || generation !== configureGeneration) return;
        const message = error instanceof Error && error.message ? error.message : "未知错误";
        postError(`拉取 Sub2API 模型列表失败：${message}`, requestId);
        return;
    }
    if (controller.signal.aborted || generation !== configureGeneration) return;
    if (names.length === 0) {
        postError("Sub2API 未返回可用模型，请检查 Key 所属分组", requestId);
        return;
    }

    const previousModels = groupFetch.models;
    const models: ChannelModel[] = names.map((name) => previousModels.find((model) => model.name === name) ?? detectChannelModel(name));
    const nextGroup: ModelGroup = {
        ...groupFetch,
        models: normalizeChannelModels(models),
    };
    const nextChannel: ModelChannel = {
        ...fetchChannel,
        groups: [nextGroup, ...otherGroups],
    };
    const allChannels = useConfigStore.getState().config.channels;
    // The canvas used to seed an empty "默认渠道" placeholder. In Sub2API-hosted
    // mode the bridge owns the channel configuration, so drop that placeholder
    // and keep only the auto-configured Sub2API channel (plus any custom channels
    // the user added themselves).
    const retainedChannels = allChannels.filter((channel) => channel.id !== "default");
    const nextChannels = retainedChannels.some((channel) => channel.id === SUB2API_CHANNEL_ID)
        ? retainedChannels.map((channel) => (channel.id === SUB2API_CHANNEL_ID ? nextChannel : channel))
        : [...retainedChannels, nextChannel];

    try {
        await updateChannels(nextChannels);
    } catch (error) {
        if (controller.signal.aborted || generation !== configureGeneration) return;
        const message = error instanceof Error && error.message ? error.message : "保存渠道失败";
        postError(message, requestId);
        return;
    }
    if (controller.signal.aborted || generation !== configureGeneration) return;
    useConfigStore.setState({
        configSelection: { tab: "builtin:channels", channelId: SUB2API_CHANNEL_ID, groupId: nextGroup.id },
    });
    postToParent({
        type: "sub2api:configured",
        keyId: data.keyId,
        keyName: data.keyName,
        models: names,
        requestId,
    });
}

async function handleClear(data: BridgeMessage) {
    const requestId = typeof data.requestId === "string" ? data.requestId : undefined;
    configureGeneration++;
    configureAbort?.abort();
    configureAbort = null;

    const allChannels = useConfigStore.getState().config.channels;
    const existing = allChannels.find((channel) => channel.id === SUB2API_CHANNEL_ID);
    if (existing) {
        const nextChannel: ModelChannel = {
            ...existing,
            groups: existing.groups.map((group) =>
                group.id === SUB2API_GROUP_ID ? { ...group, apiKey: "", hasApiKey: false } : group
            ),
        };
        try {
            await updateChannels(allChannels.map((channel) => (channel.id === SUB2API_CHANNEL_ID ? nextChannel : channel)));
        } catch (error) {
            const message = error instanceof Error && error.message ? error.message : "清除渠道失败";
            postError(message, requestId);
            return;
        }
    }
    postToParent({ type: "sub2api:cleared", requestId });
}

function onMessage(event: MessageEvent) {
    if (!parentOrigin || event.origin !== parentOrigin) return;
    if (window.parent !== window && event.source !== window.parent) return;
    const data = event.data as BridgeMessage | null;
    if (!data || typeof data !== "object" || typeof data.type !== "string") return;
    if (data.type === "sub2api:hello") {
        postReady();
        return;
    }
    if (data.type === "sub2api:configure") {
        void handleConfigure(data);
        return;
    }
    if (data.type === "sub2api:clear") {
        void handleClear(data);
    }
}

export function initSub2APIBridge() {
    if (typeof window === "undefined") return;
    parentOrigin = normalizeOrigin(SUB2API_PARENT_ORIGIN);
    if (!parentOrigin) return;
    window.addEventListener("message", onMessage);
    if (window.parent === window) return;
    if (document.readyState === "complete") {
        window.setTimeout(postReady, 0);
    } else {
        window.addEventListener("load", () => window.setTimeout(postReady, 0), { once: true });
    }
}
