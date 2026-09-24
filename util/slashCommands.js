import { getContext, extension_settings } from "../../../../extensions.js";
import { extensionName, runPipeline, saveSettings } from "../index.js";
import { presetManager } from "../ui/presetManager.js";
import { tr, trFormat } from "./i18n.js";

/* Commands:
/rc-run mesId (If no mes Id runs on last message)
/rc-runbulk From_mesId-To_mesId WaitTime (Bulk runs from X to Y message, optional wait time between requests default 1 second)
/rc-toggle toggleTo (Toggles to true or false accordingly the extension enabled, if none just toggles it)
/rc-diffToggle toggleTo (Toggles to true or false accordingly the diff viewer setting, if none just toggles it)

/rc-customrun mesId=mesId passes={1, 2, 3} (allows you to run a custom pass with specific pass settings.)
/rc-profile profileName (Switches current profile or returns the name of the current profile if nothing is passed)
*/

export function initSlashCommands() {
    const ctx = getContext();
    const SlashCommandParser = ctx.SlashCommandParser;
    const SlashCommand = ctx.SlashCommand;
    const SlashCommandArgument = ctx.SlashCommandArgument;
    const SlashCommandNamedArgument = ctx.SlashCommandNamedArgument;
    const ARGUMENT_TYPE = ctx.ARGUMENT_TYPE;

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'rc-run',
        aliases: ['recast-run'],
        helpString: tr('Run the Recast pipeline on a specific message. If no message ID is provided, runs on the last message.', 'recast.slash.rcRunHelp'),
        callback: async (args, mesId) => {
            const st = getContext();
            let targetId = mesId;
            
            if (targetId === "" || targetId === undefined || targetId === null) {
                targetId = st.chat.length - 1;
            } else {
                targetId = parseInt(targetId, 10);
            }
            
            if (isNaN(targetId) || targetId < 0 || targetId >= st.chat.length) {
                toastr.warning(tr("Invalid message ID.", "recast.toast.invalidMessageId"));
                return "";
            }
            
            const msg = st.chat[targetId];
            if (!msg || msg.is_user) {
                toastr.warning(tr("Recast can only process AI messages.", "recast.toast.canOnlyProcessAi"));
                return "";
            }
            
            runPipeline(msg.mes, targetId);
            return "";
        },
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: tr('Message ID to process', 'recast.slash.mesIdDesc'),
                isRequired: false,
                typeList: [ARGUMENT_TYPE.NUMBER],
            }),
        ],
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'rc-runbulk',
        aliases: ['recast-runbulk'],
        helpString: tr('Run the Recast pipeline on a range of messages (e.g. 5-10).', 'recast.slash.rcRunBulkHelp'),
        callback: async (args, range, waitTime) => {
            const st = getContext();
            
            if (!range || typeof range !== "string" || !range.includes("-")) {
                toastr.warning(tr("Please provide a valid range (e.g., 5-10).", "recast.toast.invalidRange"));
                return "";
            }
            
            const parts = range.split("-");
            let fromId = parseInt(parts[0], 10);
            let toId = parseInt(parts[1], 10);
            
            if (isNaN(fromId) || isNaN(toId)) {
                toastr.warning(tr("Invalid range format.", "recast.toast.invalidRangeFormat"));
                return "";
            }
            
            if (fromId > toId) {
                const temp = fromId;
                fromId = toId;
                toId = temp;
            }
            
            fromId = Math.max(0, fromId);
            toId = Math.min(st.chat.length - 1, toId);
            
            let waitMs = 1000;
            if (waitTime !== "" && waitTime !== undefined && waitTime !== null) {
                const parsedWait = parseFloat(waitTime);
                if (!isNaN(parsedWait)) {
                    waitMs = parsedWait * 1000;
                }
            }
            
            // Background async processing
            // Bulk mode forces inline replacement: runPipeline otherwise blocks on the diff
            // modal (isProcessing stays locked until Accept/Reject), which would make every
            // subsequent message return {skipped:'busy'} and no-op.
            const settings = extension_settings[extensionName];
            const prevReplaceInline = settings.replace_inline;
            settings.replace_inline = true;
            try {
                for (let i = fromId; i <= toId; i++) {
                    const msg = st.chat[i];
                    if (msg && !msg.is_user) {
                        await runPipeline(msg.mes, i);
                        if (i < toId) {
                            await new Promise(r => setTimeout(r, waitMs));
                        }
                    }
                }
            } finally {
                settings.replace_inline = prevReplaceInline;
            }
            
            return "";
        },
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: tr('Range of messages (e.g., 5-10)', 'recast.slash.rangeDesc'),
                isRequired: true,
                typeList: [ARGUMENT_TYPE.STRING],
            }),
            SlashCommandArgument.fromProps({
                description: tr('Wait time between requests in seconds (default: 1)', 'recast.slash.waitDesc'),
                isRequired: false,
                typeList: [ARGUMENT_TYPE.NUMBER],
            }),
        ],
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'rc-toggle',
        aliases: ['recast-toggle'],
        helpString: tr('Toggle the Recast extension on or off.', 'recast.slash.rcToggleHelp'),
        callback: (args, state) => {
            const settings = extension_settings[extensionName];
            if (state === "" || state === undefined || state === null) {
                settings.enabled = !settings.enabled;
            } else {
                settings.enabled = String(state).toLowerCase() === "true";
            }
            
            $("#recast_enabled").prop("checked", settings.enabled);
            saveSettings();
            
            toastr.info(settings.enabled ? tr('Recast extension is now enabled.', 'recast.toast.extensionEnabled') : tr('Recast extension is now disabled.', 'recast.toast.extensionDisabled'));
            return "";
        },
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: tr('Boolean value to set the state (true/false)', 'recast.slash.stateDesc'),
                isRequired: false,
                typeList: [ARGUMENT_TYPE.BOOLEAN],
            }),
        ],
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'rc-difftoggle',
        aliases: ['recast-difftoggle'],
        helpString: tr('Toggle the Recast diff viewer setting on or off (replace_inline).', 'recast.slash.rcDifftoggleHelp'),
        callback: (args, state) => {
            const settings = extension_settings[extensionName];
            let targetState;
            
            if (state === "" || state === undefined || state === null) {
                targetState = !settings.replace_inline;
            } else {
                targetState = String(state).toLowerCase() === "true";
            }
            
            settings.replace_inline = targetState;
            $("#recast_replace_inline").prop("checked", settings.replace_inline);
            saveSettings();
            
            toastr.info(settings.replace_inline ? tr('Recast inline replacement is now enabled (no diff).', 'recast.toast.inlineEnabled') : tr('Recast inline replacement is now disabled (diff viewer).', 'recast.toast.inlineDisabled'));
            return "";
        },
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: tr('Boolean value to set replace_inline (true/false)', 'recast.slash.replaceInlineDesc'),
                isRequired: false,
                typeList: [ARGUMENT_TYPE.BOOLEAN],
            }),
        ],
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'rc-customrun',
        aliases: ['recast-customrun'],
        helpString: tr('Run a custom set of passes on a message. (e.g., /rc-customrun mesId=5 passes={1, 3})', 'recast.slash.rcCustomrunHelp'),
        callback: async (args) => {
            const st = getContext();
            
            let targetId = args.mesId;
            if (targetId === undefined || targetId === null) {
                targetId = st.chat.length - 1;
            } else {
                targetId = parseInt(targetId, 10);
            }
            
            if (isNaN(targetId) || targetId < 0 || targetId >= st.chat.length) {
                toastr.warning(tr("Invalid message ID.", "recast.toast.invalidMessageId"));
                return "";
            }
            
            const msg = st.chat[targetId];
            if (!msg || msg.is_user) {
                toastr.warning(tr("Recast can only process AI messages.", "recast.toast.canOnlyProcessAi"));
                return "";
            }
            
            let passesStr = args.passes;
            if (!passesStr) {
                toastr.warning(tr("No passes specified. Provide passes={1, 2, 3}", "recast.toast.noPassesSpecified"));
                return "";
            }
            
            // Parse passes string "{1, 2, 3}"
            passesStr = passesStr.replace(/[{}]/g, '');
            const passIndexesToRun = passesStr.split(',').map(s => parseInt(s.trim(), 10) - 1).filter(n => !isNaN(n));
            
            if (passIndexesToRun.length === 0) {
                toastr.warning(tr("Invalid passes format.", "recast.toast.invalidPassesFormat"));
                return "";
            }
            
            // Run only the selected passes via runPipeline's options. The old
            // approach temporarily rewrote the active preset's passes and restored
            // them in a finally — no preset state is touched anymore.
            const settings = extension_settings[extensionName];
            const originalIdx = presetManager.getActivePresetIndex();

            if (originalIdx === -1) {
                toastr.warning("No active preset to modify.");
                return "";
            }

            const selectedPasses = settings.presets[originalIdx].passes
                .filter((p, idx) => passIndexesToRun.includes(idx));

            if (selectedPasses.length === 0) {
                toastr.warning(tr("No passes matched the provided indices.", "recast.toast.noPassesMatched"));
                return "";
            }

            await runPipeline(msg.mes, targetId, false, "", { passes: selectedPasses });

            return "";
        },
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'mesId',
                description: tr('Message ID to process', 'recast.slash.mesIdDesc'),
                isRequired: false,
                typeList: [ARGUMENT_TYPE.NUMBER],
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'passes',
                description: tr('List of pass indices to run, 1-based (e.g., {1, 3})', 'recast.slash.passesDesc'),
                isRequired: true,
                typeList: [ARGUMENT_TYPE.STRING],
            }),
        ],
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'rc-profile',
        aliases: ['recast-profile'],
        helpString: tr('Switches current profile or returns the name of the current profile if nothing is passed.', 'recast.slash.rcProfileHelp'),
        callback: (args, profileName) => {
            const settings = extension_settings[extensionName];
            
            if (profileName === "" || profileName === undefined || profileName === null) {
                toastr.info(trFormat(`Current Recast profile: {name}`, "recast.toast.currentPreset", { name: settings.active_preset }));
                return settings.active_preset;
            }
            
            const profileExists = settings.presets.some(p => p.name === profileName);
            if (!profileExists) {
                toastr.warning(trFormat(`Profile "{name}" not found.`, "recast.toast.presetNotFound", { name: profileName }));
                return "";
            }
            
            settings.active_preset = profileName;
            
            // Update UI
            $("#recast_preset_select").val(profileName);
            presetManager.loadActivePreset();
            saveSettings();
            
            toastr.info(trFormat(`Recast profile switched to: {name}`, "recast.toast.presetSwitched", { name: profileName }));
            return profileName;
        },
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'Name of the profile to switch to',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.STRING],
            }),
        ],
    }));
}
