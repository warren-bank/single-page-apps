var conversationNavWidth = 0;
var viewerSortOrder = "Asc";
var viewerDateFormat = "L";
var worker;
var data = new Array();
var selectedConversation = "";
var progressBar;
var hasDigitsRegexp = /\d/;
var groupNameRegexp = new RegExp('~', 'g');
// RCS Business Messaging bot address suffix — mirrors RCS_BOT_ADDRESS in KXmlParser.js (the worker
// decodes the bot's display name from the address; the page only needs to recognise the suffix).
var rcsBotAddressSuffix = "@bot.rcs.google.com";
// RCS group placeholder suffix — mirrors RCS_GOOGLE_ADDRESS in KXmlParser.js. The worker replaces
// it with the participants; it only survives to the page when a message has no <addr>s at all.
var rcsGroupAddressSuffix = "@rcs.google.com";
// Synthetic conversation keys for records with no address (drafts, and mms whose <addr>s yield
// nothing) — mirrors BUCKET_ADDRESS_PREFIX in KXmlParser.js. The key is internal, so the page
// shows the conversation's name ("Drafts", "No recipient") rather than the key itself.
var bucketAddressPrefix = "bucket:";
var currentFileContents = "";
var fileSize = 0;
var $filesLabel;
var $reloadLabel;
var selectedFiles = false;
var viewerLoadMedia = true;
var cachedRecords = [];
var disableCaching = false;
var filterTimer;
var viewerMessageLayout = "table";

// The conversation currently on screen, so switching the View re-renders it in place.
var currentRecordsLoader = null;
var currentContactNumber = null;
var currentContactName = "";

var VIEWER_THEME_STORAGE_KEY = "backupViewerTheme";

var ONE_GB = 1 * 1024 * 1024 * 1024;

// Pre-flight probe: detects cloud-placeholder files ("online-only" OneDrive/Google
// Drive/Dropbox files) before starting the parse. Placeholders report their full
// size but fail or hang when the bytes are actually read (issue seen as
// NotReadableError mid-parse on multi-GB files).
var PROBE_MIN_FILE_SIZE = 50 * 1024 * 1024;
var PROBE_SLICE_BYTES = 64 * 1024;
var PROBE_TIMEOUT_MS = 10000;

/**
 * Reads a small slice from the start and the end of the file to verify the bytes
 * are actually available on disk. Resolves "ok" when both reads complete, "timeout"
 * when they don't finish within PROBE_TIMEOUT_MS (likely a placeholder being
 * hydrated by the sync client), and rejects when a read fails outright.
 */
function probeFileReadable(file) {
    function readSlice(blob) {
        return new Promise(function (resolve, reject) {
            var reader = new FileReader();
            reader.onload = function () { resolve(); };
            reader.onerror = function () { reject(reader.error); };
            reader.readAsArrayBuffer(blob);
        });
    }
    var head = readSlice(file.slice(0, Math.min(PROBE_SLICE_BYTES, file.size)));
    var tail = readSlice(file.slice(Math.max(0, file.size - PROBE_SLICE_BYTES), file.size));
    var probe = Promise.all([head, tail]).then(function () { return "ok"; });
    var timeout = new Promise(function (resolve) {
        setTimeout(function () { resolve("timeout"); }, PROBE_TIMEOUT_MS);
    });
    return Promise.race([probe, timeout]);
}

function formatFileSize(bytes) {
    if (bytes >= 1024 * 1024 * 1024) return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
    if (bytes >= 1024 * 1024)        return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
    if (bytes >= 1024)               return (bytes / 1024).toFixed(2) + ' KB';
    return bytes + ' B';
}

function showViewerNote(message) {
    var noteRow = document.getElementById("viewerLargeFileNoteRow");
    var noteDiv = document.getElementById("viewerLargeFileNote");
    if (noteRow && noteDiv) {
        noteDiv.innerHTML = '<span>' + message + '</span>' +
            '<button type="button" class="viewer-warning-dismiss" onclick="hideViewerNote();" title="Dismiss">&#x2715;</button>';
        noteRow.style.display = "";
    }
}

function hideViewerNote() {
    var noteRow = document.getElementById("viewerLargeFileNoteRow");
    if (noteRow) {
        noteRow.style.display = "none";
    }
}

function checkFileSizeAndAdjustSettings() {
    if (selectedFiles && selectedFiles.length === 1 && selectedFiles[0].size > ONE_GB) {
        document.getElementById("viewerLoadMediaCheckBox").checked = false;
        document.getElementById("viewerCacheMessagesCheckBox").checked = false;
        showViewerNote("This file is larger than 1 GB. To reduce the risk of running out of memory, " +
            "<strong>Load images and other media</strong> and <strong>Cache messages</strong> have been unchecked.");
    } else {
        hideViewerNote();
    }
}

function loadFile() {
    moment.locale(window.navigator.userLanguage || window.navigator.language);
    setUserPreferences();
    currentRecordsLoader = null;
    setPanelHtml('backupViewerRecordsList', "");
    setPanelHtml('backupViewerConversations', "");
    // Collapsing the list leaves inline width/display on the panel; a new file has to start
    // from the expanded state, or the freshly built conversation list stays invisible behind
    // the show arrow.
    $("#backupViewerConversations").css({ width: "", display: "" });
    $("#backupViewerShowConversationsButton").hide();

    if (selectedFiles.length != 1) {
        $filesLabel.text("Please select 1 XML Backup file").addClass("error");
        return;
    }
    if (selectedFiles[0].type != "text/xml") {
        $filesLabel.text("Only XML files are supported").addClass("error");
        return;
    }

    $filesLabel.text(selectedFiles[0].name).removeClass("error");
    $reloadLabel.removeClass("disabled").removeClass("bv-needs-apply");
    resetProgressBar();
    document.getElementById('backupViewerProgressBarContainerDiv').scrollIntoView(true);
    document.getElementById('backupViewerConversations').style.height = "95vh";
    document.getElementById('backupViewerRecordsList').style.height = "95vh";
    fileSize = selectedFiles[0].size;

    if (fileSize >= PROBE_MIN_FILE_SIZE) {
        probeFileReadable(selectedFiles[0]).then(function (result) {
            if (operationCancelled) {
                return;
            }
            if (result === "timeout") {
                showViewerNote("This file is taking unusually long to read. If it is stored in a cloud folder " +
                    "(OneDrive, Google Drive or Dropbox) as online-only, your computer may be downloading it right now. " +
                    "Loading will continue, but it may be slow or fail &mdash; for best results, make the file " +
                    "<strong>fully available offline</strong> first and then reload it.");
            }
            startParsingFile();
        }, function (err) {
            if (operationCancelled) {
                return;
            }
            hideProgressBar();
            var probeErrorName = err && err.name ? err.name + (err.message ? ": " + err.message : "") : String(err);
            var viewerError = 'Pre-flight file check failed: ' + probeErrorName +
                ' __ Platform: ' + navigator.platform +
                ' __ Size: ' + formatFileSize(fileSize) + ' (' + fileSize.toLocaleString() + ' bytes)';
            setPanelHtml('backupViewerRecordsList', "<div class='viewer-warning-note'>" +
                "<span>The file could not be read. It appears to be stored <strong>online-only</strong> in a cloud folder " +
                "(e.g. OneDrive, Google Drive or Dropbox \"free up space\" files), or it was moved or locked by another program. " +
                "Please make the file fully available offline / download a complete copy to this device, then select it again.</span>" +
                "</div><br/>" +
                "If the file is fully available on this device and the problem persists, <a href='https://synctech.com.au/report-issues/' target='_blank' onclick='document.getElementById(\"viewer-error-contact-form\").submit(); return false;'>Report this problem</a>.<br/><br/>" +
                'When reporting the problem, please copy & paste all the information below.<br/><br/>' +
                '================================<br/>' +
                'Error: ' + probeErrorName + ' (pre-flight file check)<br/>' +
                '================================<br/>');
            document.getElementById('viewer_logs').value = viewerError;
            gtag('event', 'ViewBackup-Error', {
                'error_details': viewerError
            });
        });
    } else {
        startParsingFile();
    }
}

function startParsingFile() {
    createWorker();

    cachedRecords = [];
    worker.postMessage({
        'cmd': disableCaching ? 'readAllConversations' : 'loadAllForCache',
        'files': selectedFiles,
        'sortOrder': viewerSortOrder,
        'loadMedia': viewerLoadMedia,
        'startDate': viewerDateStart,
        'endDate': viewerDateEnd,
    });
    gtag('event', 'ViewBackup-LoadFile', {
        'file_size': selectedFiles[0].size
    });
}

function showMedia(messageIndex, partIndex) {
    data = new Array();
    var mediaDiv = document.getElementById("mmsMedia_" + messageIndex + "_" + partIndex);
    mediaDiv.innerHTML = "<img src= 'img/loading.gif'/>";
    mediaDiv.style.visibility = "visible";
    document.getElementById("mmsMediaLink_" + messageIndex + "_" + partIndex).style.display = "none";
    createWorker();
    worker.postMessage({ 'cmd': 'readBinaryData', 'files': selectedFiles, 'messageIndex': messageIndex, 'partIndex': partIndex });
}

function printConversation() {
    var printWindow = window.open('', 'PRINT', 'height=400,width=600');
    printWindow.document.write('<html><head><title>' + document.title + '</title>');
    printWindow.document.write('<link rel="stylesheet" href="css/StyleSheet.css" type="text/css" />');
    printWindow.document.write('</head><body >');
  //printWindow.document.write('<h1>' + document.title + '</h1>');
    printWindow.document.write(document.getElementById("backupViewerRecordsList").innerHTML);
    printWindow.document.write('</body></html>');

    /* Delay the print event to make it work in Chrome */
    setInterval(function () {
        printWindow.document.close();
        printWindow.focus();
        printWindow.print();
        printWindow.close();
    }, 1000);

    gtag('event', 'ViewBackup-Print' + currentFileContents, {});

    return true;
}

function selectConversation() {
    // Whichever layout rendered the records: the table, or the chat bubble list.
    var records = document.getElementById("backupViewerRecordsListTable") ||
        document.getElementById("backupViewerRecordsListChat");
    if (records) {
        selectElementContents(records);
    }
}

function selectElementContents(el) {
    var body = document.body, range, sel;
    if (document.createRange && window.getSelection) {
        range = document.createRange();
        sel = window.getSelection();
        sel.removeAllRanges();
        try {
            range.selectNodeContents(el);
            sel.addRange(range);
        } catch (e) {
            range.selectNode(el);
            sel.addRange(range);
        }
    } else if (body.createTextRange) {
        range = body.createTextRange();
        range.moveToElementText(el);
        range.select();
    }
}

function sortDateReverse(a, b) {
    if (a.date < b.date)
        return 1;
    if (a.date > b.date)
        return -1;
    return 0;
}

function sortDate(a, b) {
    if (a.date < b.date)
        return -1;
    if (a.date > b.date)
        return 1;
    return 0;
}

function isDateInRange(recordDate, startDate, endDate) {
    if (!recordDate) {
        return true;
    }
    if (startDate) {
        if (endDate) {
            return startDate <= recordDate && endDate >= recordDate;
        }
        return startDate <= recordDate;
    } else if (endDate) {
        return endDate >= recordDate;
    }
    return true;
}

// The Table/Chat toggle lives with the messages it controls (in the conversation header),
// not in the pre-load settings. Rebuilt with each header, so it reflects the current layout
// and switching it re-renders the open conversation in place. Omitted for call logs, which
// always render as the table.
function buildViewToggle() {
    if (currentFileContents == "calls") {
        return "";
    }
    return "<span class='bv-view-toggle'>" +
        "<label for='viewerMessageLayout'>View:</label>" +
        "<select id='viewerMessageLayout' onchange='handleMessageLayoutChange();'>" +
        "<option value='table'" + (viewerMessageLayout == "table" ? " selected" : "") + ">Table</option>" +
        "<option value='chat'" + (viewerMessageLayout == "chat" ? " selected" : "") + ">Chat bubbles</option>" +
        "</select></span>";
}

// Builds the conversation header HTML. The "Download All Media" link starts hidden and is
// revealed (see setDownloadMediaLinkVisible) only once we know the conversation has media.
function buildConversationHeader(contactNumber, contactName) {
    let dateRangeForDisplay = "";
    if (viewerDateStart) {
        if (viewerDateEnd) {
            dateRangeForDisplay = "<br/> between " + getDisplayDate(viewerDateStart) + " and " + getDisplayDate(viewerDateEnd);
        } else {
            dateRangeForDisplay = "<br/> after " + getDisplayDate(viewerDateStart);
        }
    } else if (viewerDateEnd) {
        dateRangeForDisplay = "<br/> before " + getDisplayDate(viewerDateEnd);
    }

    return "<div class='bv-conv-title'>" +
        (contactNumber ? "Conversation with " + contactName : contactName) +
        dateRangeForDisplay +
        "</div>" +
        "<div class='bv-conv-actions backupViewerNoPrint'>" +
        "<span class='bv-conv-buttons'>" +
        "<button class='bv-action' onclick='printConversation()'>Print</button>" +
        "<button class='bv-action' onclick='selectConversation()'>Select</button>" +
        "<span id='backupViewerDownloadMediaLink' style='display:none'>" +
        "<button class='bv-action' onclick='downloadMedia(\"" + contactNumber + "\");event.preventDefault();'>Download All Media</button>" +
        "</span>" +
        "</span>" +
        buildViewToggle() +
        "</div>";
}

// True if any displayed record carries downloadable MMS media (the same non-smil/non-text
// parts the download collects). getPartBody/getPartBodyFull mark those with an "mmsMedia_"
// element; the "media too large" note also signals a media part is present.
function conversationHasMedia(records) {
    for (var i = 0; i < records.length; i++) {
        var content = records[i].content;
        if (content && (content.indexOf("mmsMedia_") !== -1 || content.indexOf("media too large") !== -1)) {
            return true;
        }
    }
    return false;
}

function setDownloadMediaLinkVisible(visible) {
    var link = document.getElementById("backupViewerDownloadMediaLink");
    if (link) {
        link.style.display = visible ? "inline" : "none";
    }
}

// Chat bubbles model a sent/received exchange, which call logs are not, so a calls backup
// always renders as the table regardless of the selected View.
function shouldUseChatLayout() {
    return viewerMessageLayout == "chat" && currentFileContents != "calls";
}

// Cached records carry "address"; records streamed by readAllRecords carry "number".
function getRecordAddress(record) {
    return record.address !== undefined ? record.address : record.number;
}

// record.type is HTML: a plain label ("Sent"/"Received"), optionally followed by the
// "<br/><br/>Sender: X" suffix that getMmsSender/formatSender append to received group
// and RCS messages.
function parseRecordType(type) {
    var typeHtml = type ? type : "";
    var label = typeHtml.split("<")[0].trim();
    var senderMatch = /Sender:\s*([\s\S]*)$/.exec(typeHtml);
    return {
        label: label,
        sender: senderMatch ? senderMatch[1].trim() : "",
        outgoing: label.indexOf("Sent") === 0
    };
}

// The two panels are placeholders until there is something to put in them: an empty
// #backupViewerConversations would otherwise draw its frame, and both would reserve their
// 50vh height, before a file is even selected. This can't be a CSS :empty rule -- the
// WordPress host page ships a &nbsp; inside both divs, so they are never empty there.
function setPanelHtml(panelId, html) {
    var panel = document.getElementById(panelId);
    panel.innerHTML = html;
    panel.classList.toggle("bv-panel-filled", html !== "");
}

// Renders the records panel (header + empty body) and returns the element that
// appendRecord() adds each record to.
function buildRecordsContainer() {
    if (shouldUseChatLayout()) {
        setPanelHtml('backupViewerRecordsList',
            "<div class='backupViewerTableHeader'>" + selectedConversation + "</div>" +
            "<div class='backupViewerChat' id='backupViewerRecordsListChat'></div>");
        return document.getElementById("backupViewerRecordsListChat");
    }

    setPanelHtml('backupViewerRecordsList',
        "<table style='border-spacing:0'>" +
        " <tr>" +
        "   <td class='backupViewerTableHeader'> " + selectedConversation + "</td>" +
        " </tr>" +
        " <tr>" +
        "  <td style='padding:0px'>" +
        "    <table class='backupViewerTable' id='backupViewerRecordsListTable'>" +
        "      <colgroup>" +
        "       <col style=\"width:80px\"/>" +
        "       <col style=\"width:190px\"/>" +
        "      </colgroup>" +
        "      <tr>" +
        "       <th>Type</th>" +
        "       <th>Date</th>" +
        "       <th>Name/Number</th>" +
        "       <th>" + (currentFileContents == "calls" ? "Call Duration" : "Message Body") + "</th>" +
        "      </tr>" +
        "     </table>" +
        "  </td>" +
        " </tr > " +
        "</table>");

    return document.getElementById("backupViewerRecordsListTable");
}

function appendRecord(container, record) {
    if (shouldUseChatLayout()) {
        appendChatBubble(container, record);
    } else {
        appendTableRow(container, record);
    }
}

function appendTableRow(table, record) {
    var row = table.insertRow(-1);
    var cell0 = row.insertCell(0);
    cell0.innerHTML = record.type;
    var cell1 = row.insertCell(1);
    cell1.innerHTML = getDisplayDate(record.date);
    var cell2 = row.insertCell(2);
    cell2.classList.add("dont-break-out");
    cell2.innerHTML = getDisplayName(getRecordAddress(record), record.name);
    var cell3 = row.insertCell(3);
    cell3.classList.add("dont-break-out");
    cell3.innerHTML = record.content;
}

function appendChatBubble(chat, record) {
    var typeInfo = parseRecordType(record.type);

    var message = document.createElement("div");
    message.className = "bv-msg " + (typeInfo.outgoing ? "bv-msg--out" : "bv-msg--in");

    if (!typeInfo.outgoing) {
        // Group/RCS messages name the individual sender; otherwise fall back to the contact.
        var sender = document.createElement("div");
        sender.className = "bv-msg__sender dont-break-out";
        // record.name (and the "Sender:" suffix in record.type) are already HTML-escaped by the
        // worker, exactly like the table cell and the conversation list render them — so this must
        // be innerHTML, or "M&S" would show as "M&amp;S".
        sender.innerHTML = typeInfo.sender ? typeInfo.sender : getDisplayName(getRecordAddress(record), record.name);
        message.appendChild(sender);
    }

    var bubble = document.createElement("div");
    bubble.className = "bv-msg__bubble dont-break-out";
    bubble.innerHTML = record.content;
    message.appendChild(bubble);

    var meta = document.createElement("div");
    meta.className = "bv-msg__meta";
    var displayDate = getDisplayDate(record.date);
    meta.textContent = displayDate ? typeInfo.label + " · " + displayDate : typeInfo.label;
    message.appendChild(meta);

    chat.appendChild(message);
}

function loadRecords(contactNumber, contactName) {
    resetProgressBar();
    setUserPreferences()
    currentRecordsLoader = loadRecords;
    currentContactNumber = contactNumber;
    currentContactName = contactName;
    selectedConversation = buildConversationHeader(contactNumber, contactName);
    setPanelHtml('backupViewerRecordsList', "");
    createWorker();
    worker.postMessage({
        'cmd': 'readAllRecords',
        'files': selectedFiles,
        'number': contactNumber,
        'sortOrder': viewerSortOrder,
        'loadMedia': viewerLoadMedia,
        'startDate': viewerDateStart,
        'endDate': viewerDateEnd,
    });
    document.getElementById('backupViewerProgressBarContainerDiv').scrollIntoView(true);
}

function loadRecordsFromCache(contactNumber, contactName) {
    resetProgressBar();
    setUserPreferences()
    currentRecordsLoader = loadRecordsFromCache;
    currentContactNumber = contactNumber;
    currentContactName = contactName;
    selectedConversation = buildConversationHeader(contactNumber, contactName);
    setPanelHtml('backupViewerRecordsList', "");
    document.getElementById('backupViewerProgressBarContainerDiv').scrollIntoView(true);

    var recordsContainer = buildRecordsContainer();

    // Get an array of filtered records to display and sort it
    var recordsToRender = [];
    for (var i = 0; i < cachedRecords.length; i++) {
        let record = cachedRecords[i];
        if (!contactNumber || (record.searchAddress == contactNumber)) {
            recordsToRender.push(record);
        }
    }

    if (viewerSortOrder == "Asc") {
        recordsToRender.sort(sortDate);
    } else {
        recordsToRender.sort(sortDateReverse);
    }

    setDownloadMediaLinkVisible(conversationHasMedia(recordsToRender));

    // Update the UI in chunks to make sure its not locked up for too long at once.
    var counter = 0;
    var recordsRendered = 0;
    const recordCount = recordsToRender.length;
    const chunkSize = 1000;
    function displayInChunks() {
        if (operationCancelled) {
            // The user cancelled mid-render of a large conversation; stop adding rows.
            return;
        }
        var chunkCount = chunkSize;
        while (chunkCount-- && counter < recordCount) {
            let record = recordsToRender[counter];

            appendRecord(recordsContainer, record);
            recordsRendered++;
            counter++;
            updateProgressBar(recordsRendered, recordCount);
        }

        if (counter < recordCount) {
            // set Timeout for async iteration
            setTimeout(displayInChunks, 1);
        } else {
            // end of loop
            hideProgressBar();
        }
    }
    displayInChunks();
}

// Roll over to a new zip before the classic-zip 4 GB / 65535-entry limits (and before
// Blob sizes that are known to be fragile on Safari/iOS).
var ZIP_SPLIT_MAX_BYTES = 3.5 * 1024 * 1024 * 1024;
var ZIP_SPLIT_MAX_ENTRIES = 60000;

var zipBuilder = null;
var zipArchiveIndex = 1;
var mediaFilesReceived = 0;
var downloadFolderName = null; // leaf name of the folder picked via showDirectoryPicker
var pendingDownloadNumber = null;
var operationCancelled = false; // set by the Cancel button to stop worker + main-thread render

// Re-parent the fixed-position modal overlays to <body>. In production the viewer is embedded
// in a WordPress page; if any theme/page-builder wrapper between the viewer and <body> has a
// transform/filter/perspective/will-change, it becomes the containing block for position:fixed
// and the "full screen" overlay would shrink to that wrapper instead of covering the viewport.
// Direct children of <body> sidestep that.
function portalOverlaysToBody() {
    var overlayIds = ["backupViewerDownloadOptionsOverlay", "backupViewerDownloadStatusOverlay"];
    for (var i = 0; i < overlayIds.length; i++) {
        var overlay = document.getElementById(overlayIds[i]);
        if (overlay && overlay.parentNode !== document.body) {
            document.body.appendChild(overlay);
        }
    }
}

function showDownloadOptions() {
    document.getElementById("backupViewerDownloadOptionsOverlay").style.display = "flex";
}

function hideDownloadOptions() {
    document.getElementById("backupViewerDownloadOptionsOverlay").style.display = "none";
}

async function downloadMedia(contactNumber) {
    // Chromium/Edge support writing each file straight to a folder (File System Access API), so
    // offer a choice between separate files and a single zip. Other browsers only get the zip.
    pendingDownloadNumber = contactNumber;
    if (typeof window.showDirectoryPicker !== "function") {
        startMediaDownload(contactNumber, null);
        return;
    }
    showDownloadOptions();
}

// "Single ZIP file" option from the download-options modal.
function downloadAsZip() {
    hideDownloadOptions();
    startMediaDownload(pendingDownloadNumber, null);
}

async function pickFolderAndDownload() {
    hideDownloadOptions();
    var dirHandle = null;
    try {
        // Must be the first await after the click so the user activation is still valid.
        dirHandle = await window.showDirectoryPicker({ mode: "readwrite" });
    } catch (err) {
        if (err.name === "AbortError") {
            // User cancelled the picker or denied access: not an error, just stop.
            hideProgressBar();
            return;
        }
        dirHandle = null; // e.g. SecurityError: fall back to the zip download
    }
    startMediaDownload(pendingDownloadNumber, dirHandle);
}

function startMediaDownload(contactNumber, dirHandle) {
    resetProgressBar();
    setUserPreferences()
    createWorker();
    zipBuilder = dirHandle ? null : createZipBuilder();
    zipArchiveIndex = 1;
    mediaFilesReceived = 0;
    downloadFolderName = dirHandle ? dirHandle.name : null;
    var message = {
        'cmd': 'loadAllMediaForDownload',
        'files': selectedFiles,
        'number': contactNumber,
        'startDate': viewerDateStart,
        'endDate': viewerDateEnd,
        'dirHandle': dirHandle,
    };
    try {
        worker.postMessage(message);
    } catch (err) {
        // Very old Chromium versions can't structured-clone a directory handle.
        message.dirHandle = null;
        zipBuilder = createZipBuilder();
        downloadFolderName = null;
        worker.postMessage(message);
    }
    document.getElementById('backupViewerProgressBarContainerDiv').scrollIntoView(true);
}

function currentZipFileName() {
    return zipArchiveIndex > 1 ? "media_" + zipArchiveIndex + ".zip" : "media.zip";
}

function getDisplayName(contactNumber, contactName) {
    if (!contactNumber) {
        return contactName;
    }
    var hasName = contactName != "(Unknown)" && contactName != "";
    if (contactNumber.indexOf(bucketAddressPrefix) === 0) {
        // A synthetic conversation (drafts, records with no recipient): the key is an internal
        // token, never something to show. Its name comes from the worker.
        return hasName ? contactName : contactNumber.substring(bucketAddressPrefix.length);
    }
    if (hasName && (contactNumber.indexOf(rcsBotAddressSuffix) > -1 || contactNumber.indexOf(rcsGroupAddressSuffix) > -1)) {
        // RCS bot or group placeholder: the worker decoded the business/group name from the address;
        // the base32 address itself is meaningless to the reader (and contains digits, so it would
        // otherwise be appended).
        return contactName;
    }
    if (hasDigitsRegexp.test(contactNumber) && hasName) {
        return contactName + " (" + contactNumber.replace(groupNameRegexp, ", ") + ")";
    }
    return contactNumber.replace(groupNameRegexp, ", ");
}

function getDisplayDate(date) {
    if (date && !isNaN(date)) {
        return moment(parseInt(date)).format(viewerDateFormat + " LTS");
    }
    return "";
}

function handleDateRadioChange() {
    if ($("#viewerAllDateRadio").is(':checked')) {
        $("#viewerDateStartInput").prop("disabled", true);
        $("#viewerDateEndInput").prop("disabled", true);
    } else {
        $("#viewerDateStartInput").prop("disabled", false);
        $("#viewerDateEndInput").prop("disabled", false);
    }
    handleFileOptionChange();
}

// The "Backup file" settings only take effect once the file is re-read, so highlight Apply as
// soon as one of them changes. Only meaningful after a file is loaded (Apply is disabled until
// then), and cleared by loadFile once the new settings are in effect.
function handleFileOptionChange() {
    var applyLabel = document.getElementById("reloadLabel");
    if (applyLabel && !applyLabel.classList.contains("disabled")) {
        applyLabel.classList.add("bv-needs-apply");
    }
}

function resetProgressBar() {
    progressBar.style.width = '0%';
    document.getElementById("backupViewerProgressBarContainerDiv").style.visibility = "visible";
    document.getElementById("backupViewerProgressCount").innerText = "";
    operationCancelled = false;
    document.getElementById("backupViewerCancelButton").style.display = "inline";
    hideDownloadStatus();
    hideDownloadOptions();
}

function showDownloadStatus(text) {
    // textContent (not innerHTML): folder and file names come from user data.
    document.getElementById("backupViewerDownloadStatusText").textContent = text;
    document.getElementById("backupViewerDownloadStatusOverlay").style.display = "flex";
}

function hideDownloadStatus() {
    document.getElementById("backupViewerDownloadStatusOverlay").style.display = "none";
}

function hideProgressBar() {
    document.getElementById("backupViewerProgressBarContainerDiv").style.visibility = "hidden";
    document.getElementById("backupViewerCancelButton").style.display = "none";
}

// Cancels the in-progress operation: the worker doing the heavy lifting (parsing / caching /
// media download) is terminated, and any main-thread chunked render is stopped via the flag.
function cancelCurrentOperation() {
    operationCancelled = true;
    if (worker) {
        worker.terminate();
        worker = null;
    }
    // Discard any partially-built zip; already-written FSA files (if any) are left in place.
    zipBuilder = null;
    hideProgressBar();
    showDownloadStatus("Cancelled.");
}

function updateProgressBar(current, total) {
    progressBar.style.width = Math.round((current / total) * 100) + '%';
    document.getElementById("backupViewerProgressCount").innerText = current;
}

function setUserPreferences() {
    const sortOrderSelect = document.getElementById("viewerSortOrder");
    viewerSortOrder = sortOrderSelect.options[sortOrderSelect.selectedIndex].value;

    const dateFormatSelect = document.getElementById("viewerDateFormat");
    const selectedFormat = dateFormatSelect.options[dateFormatSelect.selectedIndex].value;
    viewerDateFormat = selectedFormat ? selectedFormat : "L";

    // The layout select lives in the conversation header, so it only exists while a
    // conversation is open. When it is absent, keep the current choice rather than resetting.
    const layoutSelect = document.getElementById("viewerMessageLayout");
    if (layoutSelect) {
        viewerMessageLayout = layoutSelect.value;
    }

    viewerLoadMedia = document.getElementById("viewerLoadMediaCheckBox").checked;
    disableCaching = !document.getElementById("viewerCacheMessagesCheckBox").checked;

    if (document.getElementById("viewerAllDateRadio").checked) {
        viewerDateStart = null;
        viewerDateEnd = null;
    } else {
        let startDate = document.getElementById("viewerDateStartInput").valueAsDate;
        if (startDate) {
            let startDateTimeZoneOffset = startDate.getTimezoneOffset() * 60 * 1000; // minute to milliseconds
            viewerDateStart = startDate.getTime() + startDateTimeZoneOffset;
        } else {
            viewerDateStart = null;
        }
        let endDate = document.getElementById("viewerDateEndInput").valueAsDate;
        if (endDate) {
            let endDateTimeZoneOffset = endDate.getTimezoneOffset() * 60 * 1000; // minute to milliseconds
            viewerDateEnd = endDate.getTime() + endDateTimeZoneOffset + 86399000; // add 1 second less than 24 hours to get to the end of the day
        } else {
            viewerDateEnd = null;
        }
    }
}

// "auto" (or no stored value) follows prefers-color-scheme; "light"/"dark" pin the palette.
// The attribute lives on <html>, but only this viewer's stylesheet reads it, so the
// surrounding WordPress page is unaffected.
function applyViewerTheme(theme) {
    if (theme == "light" || theme == "dark") {
        document.documentElement.setAttribute("data-bv-theme", theme);
    } else {
        document.documentElement.removeAttribute("data-bv-theme");
    }
}

function setViewerTheme(theme) {
    applyViewerTheme(theme);
    try {
        localStorage.setItem(VIEWER_THEME_STORAGE_KEY, theme);
    } catch (e) {
        // Storage unavailable (private browsing): the theme still applies for this session.
    }
}

function handleThemeChange() {
    setViewerTheme(document.getElementById("viewerTheme").value);
}

function initializeViewerTheme() {
    var themeSelect = document.getElementById("viewerTheme");
    if (!themeSelect) {
        // Pages that ship no Theme selector (the WordPress page, which isn't ready for a dark
        // viewer yet) are light-only. Apply it without writing to localStorage: the PWA is
        // served from the same origin and must keep its own stored preference.
        applyViewerTheme("light");
        return;
    }

    var stored = null;
    try {
        stored = localStorage.getItem(VIEWER_THEME_STORAGE_KEY);
    } catch (e) {
        stored = null;
    }
    var theme = stored ? stored : "auto";
    themeSelect.value = theme;
    setViewerTheme(theme);
}

// Switching between the table and chat views re-renders the open conversation in place,
// so the user doesn't have to reload the file or re-pick the conversation.
function handleMessageLayoutChange() {
    setUserPreferences();
    if (currentRecordsLoader) {
        currentRecordsLoader(currentContactNumber, currentContactName);
    }
}

function downloadContent(divId, fileName, contentType) {
    var container = document.getElementById(divId);
    var dataSource = contentType.indexOf("video") == 0 ? container.childNodes[0].childNodes[1].src : container.childNodes[0].src;
    download(dataSource, fileName == null || fileName == "null" ? "file" : fileName, contentType);
}

function collapseConversations() {
    conversationNavWidth = $("#backupViewerConversations").width(); 
    $("#backupViewerConversations").animate({
        width: '0%'
    }).hide();
    $("#backupViewerShowConversationsButton").show();
}

function expandConversations() {
    $("#backupViewerConversations").show()
        .animate({
            width: conversationNavWidth
        });
    $("#backupViewerShowConversationsButton").hide();
}

// Makes the whole conversation row clickable (the row shows a pointer cursor, so only the name
// being clickable is a lie) and marks the clicked row as selected. Delegated from the table so
// the generated rows keep their existing markup (filterContacts walks those same rows).
function wireConversationSelection() {
    var contactsTable = document.getElementById("backupViewerContacts");
    if (!contactsTable) {
        return;
    }
    contactsTable.addEventListener("click", function (e) {
        var row = e.target.closest("tr");
        if (!row || !contactsTable.contains(row)) {
            return;
        }
        // The header row and the "no matches" row carry no link and stay inert.
        var link = row.querySelector("a");
        if (!link) {
            return;
        }

        if (!e.target.closest("a")) {
            // Clicked the row but not the link: forward to the link. The synthetic click bubbles
            // back into this handler, which then takes the highlight branch below.
            link.click();
            return;
        }

        var rows = contactsTable.getElementsByTagName("tr");
        for (var i = 0; i < rows.length; i++) {
            rows[i].classList.remove("bv-conversation-selected");
        }
        row.classList.add("bv-conversation-selected");
    });
}

function handleFilterKeyUp() {
    if (filterTimer) {
        clearTimeout(filterTimer);
    }

    filterTimer = setTimeout(filterContacts, 400);
}

function filterContacts() {
    var filter = document.getElementById("backupViewerContactFilter").value.toUpperCase();
    var table = document.getElementById("backupViewerContacts");
    var rows = table.getElementsByTagName("tr");
    let foundMatch = false;

    // Loop through all table rows, and hide those which don't match the search query
    for (var i = 0; i < rows.length - 1; i++) { // exclude the last row as it has the "no match" message
        let link = rows[i].getElementsByTagName("a")[0];
        if (link) {
            let txtValue = link.text;
            if (txtValue.toUpperCase().indexOf(filter) > -1) {
                rows[i].style.display = "";
                foundMatch = true;
            } else {
                rows[i].style.display = "none";
            }
        }
    }

    if (foundMatch) {
        document.getElementById("backupViewerContactsNoMatch").style.display = "none";
    } else {
        document.getElementById("backupViewerContactsNoMatch").style.display = "";
    }
}

function createWorker() {
    if (worker) {
        worker.terminate();
    }

    worker = new Worker("js/KXmlParser.js");

    worker.onmessage = function (e) {
        if (operationCancelled) {
            // Ignore any message that races in after the user cancelled (worker is being torn down).
            return;
        }
        if (typeof e.data.name !== 'undefined') {

            switch (e.data.name) {
                case "ADD_CACHE": {
                    cachedRecords.push(e.data.data);
                    break;
                }
                case "PROGRESS": {
                    updateProgressBar(e.data.current, e.data.total);
                    break;
                }
                case "FINISHED_BINARY": {
                    var mediaDiv = document.getElementById("mmsMedia_" + e.data.data.part_id);
                    mediaDiv.innerHTML = data.join('') + "<span class='backupViewerNoPrint'><br/><a href='#' onclick='downloadContent(\"mmsMedia_" + e.data.data.part_id + "\",\"" + e.data.data.file_name + "\",\"" + e.data.data.content_type + "\");'>Download</a></span>";
                    mediaDiv.style.visibility = "visible";
                    worker.terminate();
                    break;
                }
                case "FINISHED_RECORDS": {
                    var recordsContainer = buildRecordsContainer();
                    data = [];
                    var records = e.data.data;
                    for (var i = 0, iLen = records.length; i < iLen; i++) {
                        appendRecord(recordsContainer, records[i]);
                    }
                    setDownloadMediaLinkVisible(conversationHasMedia(records));
                    hideProgressBar();
                    worker.terminate();
                    break;
                }
                case "FINISHED_CONVERSATIONS": {
                    data = [];
                    data.push("<table class='backupViewerTable' id='backupViewerContacts'><tr><th class='backupViewerTH'>Select a conversation " +
                        "<div id='hideConversationsArrow' onclick='collapseConversations();'><img src='img/arrow-left.png' width='20' /></div>" +
                        "<br/><br/><input id=\"backupViewerContactFilter\" type=\"text\" placeholder=\"Filter by name or number\" onkeyup=\"handleFilterKeyUp();\" /></th></tr>");
                    var contacts = e.data.data.file_contacts;
                    var command = disableCaching ? "loadRecords" : "loadRecordsFromCache";
                    currentFileContents = e.data.data.file_contents;
                    var recordType = "";
                    if (currentFileContents == "calls") {
                        recordType = "call";
                    } else {
                        recordType = "message";
                    }

                    // Add the contacts list
                    for (var i = 0, iLen = contacts.length; i < iLen; i++) {
                        var contact = contacts[i];
                        var displayName = getDisplayName(contact.number, contact.name);
                        data.push("<tr><td><a href='#' onclick=\"" + command + "(\'" + escapeQuotes(contact.searchAddress) +
                            "\', \'" + escapeQuotes(displayName) + "\');event.preventDefault();\">" + displayName + "</a><br/>");
                        recordTypeToDisplay = recordType + (contact.count > 1 ? "s" : "");
                        data.push(contact.count + " " + recordTypeToDisplay + "<br/>");
                        if (contact.count == 1) {
                            data.push(getDisplayDate(contact.firstDate));
                        } else {
                            data.push(getDisplayDate(contact.firstDate) + " - " + getDisplayDate(contact.lastDate));
                        }
                        data.push("</td></tr>");
                    }

                    data.push("<tr id=\"backupViewerContactsNoMatch\" style=\"display:none;\"><td>There are no conversations matching the filter</td></tr>")
                    data.push("</table>");
                    setPanelHtml('backupViewerConversations', data.join(''));
                    wireConversationSelection();
                    hideProgressBar();
                    gtag('event', 'ViewBackup-LoadConversations', {
                        'conversation_count': contacts.length
                    });

                    worker.terminate();
                    break;
                }
                case "BINARY_DATA": {
                    data.push(e.data.data);
                    break;
                }
                case "BINARY_DATA_DOWNLOAD": {
                    download(e.data.data, e.data.file_name);
                    break;
                }
                case "BINARY_DATA_DOWNLOAD_INITIATED": {
                    var mediaDiv = document.getElementById("mmsMedia_" + e.data.data);
                    mediaDiv.innerHTML = "";
                    mediaDiv.style.visibility = "none";
                    document.getElementById("mmsMediaLink_" + e.data.data).style.display = "inline";
                    break;
                }
                case "MEDIA_PART": {
                    // Zip download path: one attachment at a time, transferred (not copied)
                    // from the worker; the builder only keeps a Blob reference to it.
                    var part = e.data.data;
                    zipBuilder.addFile(part);
                    mediaFilesReceived++;
                    if (zipBuilder.currentSize > ZIP_SPLIT_MAX_BYTES || zipBuilder.entryCount >= ZIP_SPLIT_MAX_ENTRIES) {
                        download(zipBuilder.finalize(), currentZipFileName(), "application/zip");
                        zipArchiveIndex++;
                        zipBuilder = createZipBuilder();
                    }
                    // Ack so the worker decodes the next part (backpressure).
                    worker.postMessage({ 'cmd': 'mediaPartAck' });
                    break;
                }
                case "ALL_MEDIA_DONE": {
                    var mediaResult = e.data.data;
                    worker.terminate();
                    hideProgressBar();
                    if (mediaResult.count == 0) {
                        showDownloadStatus("No media attachments found for this selection.");
                        break;
                    }
                    var fileWord = mediaResult.count > 1 ? " files" : " file";
                    if (mediaResult.mode == "zip") {
                        // Only download the last archive if it holds entries — the final part may
                        // have tripped a rollover, leaving an empty trailing builder behind.
                        if (zipBuilder.entryCount > 0) {
                            download(zipBuilder.finalize(), currentZipFileName(), "application/zip");
                        } else {
                            zipArchiveIndex--; // the empty trailing archive is never written
                        }
                        zipBuilder = null;
                        var zipNames = zipArchiveIndex > 1 ? "media.zip - media_" + zipArchiveIndex + ".zip" : "media.zip";
                        showDownloadStatus("Downloaded " + mediaResult.count + " media" + fileWord + " as " + zipNames + ".");
                    } else {
                        // The web can only see the picked folder's leaf name, not its full path.
                        var folderLocation = downloadFolderName ? 'inside "' + downloadFolderName + '"' : "inside the folder you selected";
                        showDownloadStatus("Saved " + mediaResult.count + " media" + fileWord + ' to the "' + mediaResult.folderName + '" folder ' + folderLocation + ".");
                    }
                    gtag('event', 'ViewBackup-Download', {
                        'method': mediaResult.mode,
                        'file_count': mediaResult.count
                    });
                    break;
                }
                case "MEDIA_ERROR": {
                    worker.terminate();
                    hideProgressBar();
                    var mediaError = e.data.data;
                    var savedNote = mediaFilesReceived > 0 ? " " + mediaFilesReceived + " file(s) were processed before the error." : "";
                    alert("Could not save the media files: " + mediaError.message +
                        (mediaError.fileName ? " (file: " + mediaError.fileName + ")" : "") + savedNote);
                    break;
                }
                case "ATTACHMENT_TOO_BIG": {
                    var mediaDiv = document.getElementById("mmsMedia_" + e.data.data.part_id);
                    mediaDiv.innerHTML = "**Attachment media too large to load**";
                    mediaDiv.style.visibility = "visible";
                    worker.terminate();
                    break;
                }

                default: {
                    alert("Unknown Data");
                    break;
                }
            }
        } else {
            data.push(e.data);
        }
    };

    worker.onerror = function (e) {
        if (operationCancelled) {
            return; // tearing the worker down after a cancel; not a real error
        }
        hideProgressBar();

        var viewerError = e.message +
            ' __ Line ' + e.lineno + ' in ' + e.filename +
            ' __ Platform: ' + navigator.platform +
            ' __ Size: ' + formatFileSize(fileSize) + ' (' + fileSize.toLocaleString() + ' bytes)';

        var errorDetails = "There was an error processing the file. Please try again by reloading the page. If the issue persists, <a href='https://synctech.com.au/report-issues/' target='_blank' onclick='document.getElementById(\"viewer-error-contact-form\").submit(); return false;'>Report this problem</a>.<br/><br/>" +
            'When reporting the problem, please copy & paste all the information below.<br/><br/>' +
            '================================<br/>' +
            'Error: ' + e.message + ",<br/> Line " + e.lineno + " in " + e.filename + "<br/>" +
            '================================<br/>';

        var finalMessage = "";

        if (navigator.userAgent.indexOf("Android") > 0) {
            finalMessage =
                "<strong>If you are trying to view a backup from Google Drive, please make sure you have downloaded the backup file locally on the phone and then select the file from the downloads folder.<br/>" +
                "Selecting a file directly from Google Drive will not work.<br/>" +
                "We recommend using the built-in viewer in SMS Backup & Restore for viewing the contents of the backup file.<br/> " +
                "To do so, open Menu > View backups in the app.</strong><br/><br/>";
            if (e.message.indexOf("NotReadableError") < 0) {
                finalMessage += errorDetails;
            }
        } else if (navigator.userAgent.indexOf("iPhone") > 0) {
            finalMessage =
                "<strong>If you are trying to view a backup from Google Drive, please make sure you have downloaded the file on the phone. " +
                "Opening a file directly from Google Drive will not work.</strong><br/>" + errorDetails;
        } else {
            finalMessage = errorDetails;
        }

        if (e.message && e.message.indexOf("DataCloneError") >= 0) {
            finalMessage = "<div class='viewer-warning-note'>" +
                "<span>A memory error occurred while processing this file. " +
                "Try disabling <strong>Cache messages</strong> to reduce memory usage, or use a " +
                "<strong>date range filter</strong> to load fewer messages at a time.</span>" +
                "</div><br/>" + finalMessage;
        }

        if (e.message && e.message.indexOf("NotReadableError") >= 0) {
            finalMessage = "<div class='viewer-warning-note'>" +
                "<span>The file could not be read. If you are opening a file directly from Google Drive or another cloud storage app, " +
                "please <strong>download the file to your device first</strong> and then select the downloaded copy. " +
                "This can also happen if the file was <strong>modified, moved or synced by another program</strong> after it was " +
                "selected &mdash; in that case, select the file again and retry.</span>" +
                "</div><br/>" + finalMessage;
        }

        setPanelHtml('backupViewerRecordsList', finalMessage);
        document.getElementById('viewer_logs').value = viewerError;
        worker.terminate();
        gtag('event', 'ViewBackup-Error', {
            'error_details': viewerError
        });
    };
}

function escapeQuotes(text) {
    if (!text) {
        return text;
    }
    return text.replace(/\'/g, "\\'").replace(/\"/g, '&quot;').replace(/&#39;/g, '\\&#39;')
}

function hasClassSupport() {
    try {
        eval('"use strict"; class foo {}');
        return true;
    } catch (e) {
        return false;
    }
}

// Wires up the viewer's static controls. These used to be inline on* attributes in the page
// markup, but the WordPress page that hosts the viewer is edited through the WP visual editor,
// which strips on* attributes when the page is saved: it had already dropped Cancel, the media
// download options (Save as separate files / Single ZIP file / Cancel / OK), both overlay
// dismiss handlers and the show-conversations arrow, leaving those controls dead on the live
// site. ids and classes survive that editor untouched, so binding from here keeps the controls
// working whatever the markup goes through. Nothing in the page may rely on an on* attribute.
function wirePageControls() {
    var on = function (element, eventName, handler) {
        if (element) {
            element.addEventListener(eventName, handler);
        }
    };
    var onById = function (id, eventName, handler) {
        on(document.getElementById(id), eventName, handler);
    };

    // Backup-file options: each of these only takes effect on Apply.
    var fileOptionIds = ["viewerLoadMediaCheckBox", "viewerCacheMessagesCheckBox", "viewerSortOrder",
        "viewerDateFormat", "viewerDateStartInput", "viewerDateEndInput"];
    for (var i = 0; i < fileOptionIds.length; i++) {
        onById(fileOptionIds[i], "change", handleFileOptionChange);
    }
    onById("viewerAllDateRadio", "change", handleDateRadioChange);
    onById("viewerDateRangeRadio", "change", handleDateRadioChange);
    // Only pwa.html ships the Theme selector; the website is light-only.
    onById("viewerTheme", "change", handleThemeChange);

    onById("reloadLabel", "click", loadFile);
    // Defined by the hosting page's own script, and absent from pwa.html, so it is resolved at
    // click time rather than now.
    onById("install-button", "click", function () { promptInstall(); });
    onById("backupViewerCancelButton", "click", function (e) {
        e.preventDefault();
        cancelCurrentOperation();
    });
    onById("backupViewerShowConversationsButton", "click", expandConversations);

    // Clicking the backdrop dismisses the modal; clicking the modal itself must not.
    onById("backupViewerDownloadOptionsOverlay", "click", function (e) {
        if (e.target === this) {
            hideDownloadOptions();
        }
    });
    onById("backupViewerDownloadStatusOverlay", "click", function (e) {
        if (e.target === this) {
            hideDownloadStatus();
        }
    });

    // The modal buttons carry no ids, so they are resolved by position within their own modal.
    var downloadOptionButtons = document.querySelectorAll("#backupViewerDownloadOptions .backupViewerModalButtons button");
    on(downloadOptionButtons[0], "click", pickFolderAndDownload);
    on(downloadOptionButtons[1], "click", downloadAsZip);
    on(document.querySelector("#backupViewerDownloadOptions .backupViewerModalCancel a"), "click", function (e) {
        e.preventDefault();
        hideDownloadOptions();
    });
    on(document.querySelector("#backupViewerDownloadStatus .backupViewerModalButtons button"), "click", hideDownloadStatus);
}

function initializeBackupViewer() {

    // Check for the various API support.
    if (window.File && window.FileReader && window.FileList && window.Blob && hasClassSupport()) {
        // Great success! All the APIs are supported.
        document.getElementById("backupViewerNotAvailable").style.display = "none";
    } else {
        document.getElementById("backupViewerAvailable").style.visibility = "hidden";
        document.getElementById("backupViewerNotAvailable").style.display = "visible";
    }
    progressBar = document.getElementById("backupViewerProgressBar");
    initializeViewerTheme();
    portalOverlaysToBody();
    wirePageControls();
    document.getElementById('files').addEventListener('change', function (e) {
        selectedFiles = e.target.files;
        checkFileSizeAndAdjustSettings();
        loadFile();
    });

    var $form = $('.viewer-selection-box');
    $filesLabel = $('#viewerFileLabel');
    $reloadLabel = $('#reloadLabel')
    $form.on('drag dragstart dragend dragover dragenter dragleave drop', function (e) {
        e.preventDefault();
        e.stopPropagation();
    }).on('dragover dragenter', function () {
        $form.addClass('is-dragover');
    }).on('dragleave dragend drop', function () {
        $form.removeClass('is-dragover');
    }).on('drop', function (e) {
        selectedFiles = e.originalEvent.dataTransfer.files;
        checkFileSizeAndAdjustSettings();
        loadFile();
    });

}
