// core/messageWriter.js — writes pipeline results into ST's chat data and DOM,
// plus the generation lock used while a pipeline runs.
import { getContext } from "../../../../extensions.js";
import { updateMessageBlock, messageFormatting, setSendButtonState, showSwipeButtons } from "../../../../../script.js";
import { pinChatScroll } from "../util/chatScroll.js";
import { isChatSwitched } from "./runState.js";

// setButtonState AKA block all generations. If there's any other better way to do this
// please tell me... It has to yield other extensions like qvink and vectorization.
export function setButtonState(state) { // False unlocks, true locks it
    if (typeof setSendButtonState === 'function') {
        setSendButtonState(state);
    }

    if (!state) {
        showSwipeButtons() // Oh my god wolf is godsend
    }
}

// Makes sure to update the message in chat. Had a lot of trouble in the past with this so there may be a bit too much stuff
export function safeUpdateMessageText(mesId, msg) {
    // Central epoch guard: never render into a chat the pipeline doesn't own.
    if (isChatSwitched()) {
        console.warn("Recast: chat switched during pipeline — skipping message render.");
        return;
    }

    // This update ends in MESSAGE_EDITED, which other extensions react to with their
    // own scrolls — pin the position so the user's place survives them. No-op when
    // the user is at the bottom.
    pinChatScroll();

    try {
        updateMessageBlock(mesId, msg);
    } catch (e) {
        console.warn("Recast: Non-fatal error in updateMessageBlock", e);
    }

    const mesEl = $(`#chat .mes[mesid="${mesId}"]`);
    if (mesEl.length > 0) {
        const mesTextEl = mesEl.find('.mes_text');
        if (mesTextEl.length > 0) {
            mesTextEl.empty();
            mesEl.find('.mes_edit_buttons').css('display', 'none');
            mesEl.find('.mes_buttons').css('display', '');
            mesTextEl.append(
                messageFormatting(
                    msg.mes,
                    msg.name,
                    msg.is_system,
                    msg.is_user,
                    mesId,
                    {},
                    false
                )
            );
        }

        const mesBiasEl = mesEl.find('.mes_bias');
        if (mesBiasEl.length > 0) {
            mesBiasEl.empty();
            if (msg.extra?.bias) {
                mesBiasEl.append(messageFormatting(msg.extra.bias, '', false, false, -1, {}, false));
            }
        }
    }

    // This may fire extensions twice? Hopefully no one complains
    const st = getContext();
    if (st.eventSource && st.event_types?.MESSAGE_EDITED) {
        try {
            st.eventSource.emit(st.event_types.MESSAGE_EDITED, mesId);
        } catch (e) {
            console.warn("Recast: Non-fatal error emitting MESSAGE_EDITED", e);
        }
    }
}
