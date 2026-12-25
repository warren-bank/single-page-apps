var NUMBER_COMPARISION_LENGTH = 8;

/**
 * Google Messages stores RCS group threads (and sometimes 1:1 RCS threads, e.g. when iOS users
 * start using RCS) with an address ending in this suffix instead of the real participant
 * number(s); the participants are read from the child <addr> elements instead (Android ticket
 * #370). For groups the local part is lowercase base32 of three unit-separator (0x1F) separated
 * segments, "<group name, URL-encoded> US <owner's number> US <group id>", and changes whenever
 * the group is renamed or a member's contact name changes — so decodable addresses are keyed on
 * the stable group id (decodeRcsGroupAddress / getRcsGroupKey, Android ticket #457) and
 * undecodable ones fall back to the sorted participant set.
 */
var RCS_GOOGLE_ADDRESS = "@rcs.google.com";
var RCS_GROUP_ADDRESS_SEPARATOR = String.fromCharCode(0x1f);
/**
 * Prefix of the conversation key derived for a decodable RCS group: every address the group has
 * ever had maps to RCS_GROUP_KEY_PREFIX + group id. getFixedNumber must return such keys whole.
 */
var RCS_GROUP_KEY_PREFIX = "rcs-group:";

/**
 * RCS Business Messaging ("bot") chats are stored by Google Messages with an address of the form
 * <base32>@bot.rcs.google.com, where the lowercase-base32 local part decodes to
 * "<botId with @ as __AT__>_;_<display name>_;_<brand colour>", e.g.
 * "google__AT__rbm.goog_;_Google_;_#000000". Note this suffix does NOT contain RCS_GOOGLE_ADDRESS
 * (the "@" precedes "bot."), so these never take the group-RCS <addr> path — and must not: the
 * owner's real number is in the <addr>s (not insert-address-token), so it would end up in the name.
 * Each bot has its own address, so the address is the conversation key as-is; the display name is
 * recovered by decodeRcsBotName.
 */
var RCS_BOT_ADDRESS = "@bot.rcs.google.com";
var RCS_BOT_ADDRESS_SEPARATOR = "_;_";
var BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/**
 * Some records have no address to key a conversation on: a draft (which has no recipient until it
 * is sent), or an mms whose address attribute is missing and whose <addr> elements yield nothing.
 * Dropping them made the record counts of the two reader paths disagree — loadAllForCache counted
 * only what it cached while readAllConversations counted every record read — and left the messages
 * unreachable in the UI even though the file plainly contains them. They are instead gathered into
 * these synthetic conversations, which are addresses as far as the rest of the viewer is concerned:
 * they must never look like a phone number, so getFixedNumber returns them whole (isBucketAddress)
 * exactly as it does an RCS group key, and getDisplayName shows their name instead of the key.
 */
var BUCKET_ADDRESS_PREFIX = "bucket:";
var DRAFTS_BUCKET_ADDRESS = BUCKET_ADDRESS_PREFIX + "drafts";
var NO_RECIPIENT_BUCKET_ADDRESS = BUCKET_ADDRESS_PREFIX + "no-recipient";
var BUCKET_DISPLAY_NAMES = {};
BUCKET_DISPLAY_NAMES[DRAFTS_BUCKET_ADDRESS] = "Drafts";
BUCKET_DISPLAY_NAMES[NO_RECIPIENT_BUCKET_ADDRESS] = "No recipient";

/** Whether value is one of the synthetic bucket conversation keys. */
function isBucketAddress(value) {
    return !!value && value.indexOf(BUCKET_ADDRESS_PREFIX) === 0;
}

/**
 * The bucket a record with no usable address belongs to. isDraft is the record's own type
 * (sms/@type or mms/@msg_box == "3"), read from the element before any helper advances the parser.
 */
function getBucketAddress(isDraft) {
    return isDraft ? DRAFTS_BUCKET_ADDRESS : NO_RECIPIENT_BUCKET_ADDRESS;
}

/** The conversation title for a bucket address, or "" for anything else. */
function getBucketName(address) {
    return BUCKET_DISPLAY_NAMES[address] || "";
}

/** Whether a record's type/msg_box attribute marks it as a draft. */
function isDraftMessageBox(messageBox) {
    return messageBox == "3";
}

self.addEventListener('message', function (e) {
    var data = e.data;
    switch (data.cmd) {
        case "readAllRecords":
            readAllRecords(data.files[0], data.number, data.sortOrder, data.loadMedia, data.startDate, data.endDate);
            break;
        case "readAllConversations":
            readAllConversations(data.files[0], data.sortOrder);
            break;
        case "readBinaryData":
            loadBinaryContent(data.files[0], data.messageIndex, data.partIndex);
            break;
        case "loadAllMediaForDownload":
            loadAllMediaForDownload(data.files[0], data.number, data.startDate, data.endDate, data.dirHandle).catch(function (err) {
                // Surface media-download failures as a targeted message instead of the
                // generic unhandledrejection crash dialog.
                postMessage({ name: "MEDIA_ERROR", data: { message: String(err && err.message ? err.message : err), fileName: err && err.mediaFileName ? err.mediaFileName : null } });
            });
            break;
        case "mediaPartAck":
            if (pendingMediaAckResolve) {
                var resolveAck = pendingMediaAckResolve;
                pendingMediaAckResolve = null;
                resolveAck();
            }
            break;
        case "loadAllForCache":
            loadAllForCache(data.files[0], data.sortOrder, data.loadMedia, data.startDate, data.endDate);
            break;
    }
}, false);

self.addEventListener('unhandledrejection', function (event) {
    // the event object has two special properties:
    // event.promise - the promise that generated the error
    // event.reason  - the unhandled error object
    throw event.reason + ".<br/>Stack trace: " + event.reason.stack;
});

function htmlEscape(str) {
    if (!str)
        return "";

    return str
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

//TODO Move all sorting to BackupViewer.js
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

/**
 * Function to sort Contacts by the searchAddress
 * @param {any} a
 * @param {any} b
 */
function sortContactsBySearchAddress(a, b) {
    if (a.searchAddress < b.searchAddress)
        return -1;
    if (a.searchAddress > b.searchAddress)
        return 1;
    return 0;
}

/**
 * Bucket conversations (Drafts, No recipient) sort ahead of everything else, whichever way the
 * dates run. Their date is an accident — when a draft was last edited, or when the one record that
 * could not be keyed happened to arrive — so date-sorting them buries them: in a 43-conversation
 * file Drafts landed at row 23, between two ordinary contacts, and read as missing. Between two
 * buckets the date still decides. "All " + fileContents is unshifted after the sort, so it stays
 * first. This must not be folded into sortContactsBySearchAddress, which the binary search in
 * getContact depends on.
 */
function compareBucketsFirst(a, b) {
    var aIsBucket = isBucketAddress(a.searchAddress);
    if (aIsBucket != isBucketAddress(b.searchAddress)) {
        return aIsBucket ? -1 : 1;
    }
    return 0;
}

function sortContactsByLastDateReverse(a, b) {
    var pinned = compareBucketsFirst(a, b);
    if (pinned != 0)
        return pinned;
    if (a.lastDate < b.lastDate)
        return 1;
    if (a.lastDate > b.lastDate)
        return -1;
    return 0;
}

function sortContactsByLastDate(a, b) {
    var pinned = compareBucketsFirst(a, b);
    if (pinned != 0)
        return pinned;
    if (a.lastDate < b.lastDate)
        return -1;
    if (a.lastDate > b.lastDate)
        return 1;
    return 0;
}


/**
 * Performs a binary search to get the contact from the array
 * @param {any} contacts The contacts array
 * @param {any} fixedNumber The number to search for
 */
function getContact(contacts, fixedNumber) {

    let start = 0, end = contacts.length - 1;
    while (start <= end) {
        let mid = Math.floor((start + end) / 2);
        if (contacts[mid].searchAddress === fixedNumber) {
            return contacts[mid];
        } else if (contacts[mid].searchAddress < fixedNumber) {
            start = mid + 1;
        } else {
            end = mid - 1;
        }
    }

    return null;
}

/**
 * Normalises an address for grouping/comparison. Phone numbers are reduced to their last
 * NUMBER_COMPARISION_LENGTH digits so formatting differences still match; group keys ("~") and
 * e-mail style addresses ("@" — RCS bots, email-to-MMS) are kept whole, since truncating them to
 * their last 8 characters would collapse unrelated senders (every @bot.rcs.google.com address would
 * become "ogle.com").
 */
function getFixedNumber(number) {
    if (number && number.indexOf("~") < 0 && number.indexOf("@") < 0 && !isRcsGroupKey(number) &&
        !isBucketAddress(number)) {
        return fixNumber(number);
    }

    // Every address an RCS group has had compares equal to its group key (Android parity:
    // ContactNameHelper.fixNumber).
    var groupKey = getRcsGroupKey(number);
    if (groupKey) {
        return groupKey;
    }
    if (number && number.indexOf("~") > -1) {
        // A stored group address: participant order and number format are not meaningful, so it is
        // keyed exactly like a derived one. An undecodable @rcs.google.com placeholder joined with
        // "~" lands here too and keeps its participant-set key, as before.
        return getDerivedAddressKey(number);
    }
    return number;
}

function isRcsBotAddress(address) {
    return !!address && address.indexOf(RCS_BOT_ADDRESS) > -1;
}

/**
 * Whether the address is an RCS group placeholder (contains RCS_GOOGLE_ADDRESS). Bot addresses
 * are not: "@bot.rcs.google.com" does not contain "@rcs.google.com".
 */
function isRcsGroupAddress(address) {
    return !!address && address.indexOf(RCS_GOOGLE_ADDRESS) > -1;
}

/** Whether the value is a key produced by getRcsGroupKey. */
function isRcsGroupKey(value) {
    return !!value && value.indexOf(RCS_GROUP_KEY_PREFIX) == 0;
}

/**
 * Decodes an RCS group address (see RCS_GOOGLE_ADDRESS) into { name, ownerNumber, groupId }:
 *  - name: the group name, URL-decoded ("+" is a space) and trimmed; "" when the address carries
 *    none. Not HTML-escaped.
 *  - ownerNumber: the device owner's own number, which the <addr>s may or may not include.
 *  - groupId: the stable id (UUID or 32-hex) shared by every address the group has had.
 * Returns null when the address is not a group address, its local part is not base32 (which also
 * covers "~"-joined addresses that merely contain a placeholder), it has fewer than three segments
 * or its group id is empty — callers then fall back to the participant-set key.
 */
function decodeRcsGroupAddress(address) {
    if (!isRcsGroupAddress(address)) {
        return null;
    }
    var decoded = base32DecodeToString(address.substring(0, address.indexOf("@")));
    if (!decoded) {
        return null;
    }
    var segments = decoded.split(RCS_GROUP_ADDRESS_SEPARATOR);
    if (segments.length < 3) {
        return null;
    }
    var groupId = segments[2].trim();
    if (!groupId) {
        return null;
    }
    return { name: urlDecodeGroupName(segments[0]).trim(), ownerNumber: segments[1].trim(), groupId: groupId };
}

/**
 * The name segment is application/x-www-form-urlencoded ("+" for space, %2B, %26, %2C, …) — though
 * some addresses carry it raw, which decodes unchanged unless it contains a literal "%". A
 * malformed escape leaves the whole segment as-is rather than dropping it.
 */
function urlDecodeGroupName(name) {
    try {
        return decodeURIComponent(name.replace(/\+/g, " "));
    } catch (err) {
        return name;
    }
}

/**
 * The conversation key for a decodable RCS group address (RCS_GROUP_KEY_PREFIX + group id), or
 * null when it is not decodable.
 */
function getRcsGroupKey(address) {
    var group = decodeRcsGroupAddress(address);
    return group ? RCS_GROUP_KEY_PREFIX + group.groupId : null;
}

var RCS_PROTO_PREFIX = "proto:";
var RCS_TRANSACTION_ID_GROUP_PATH = [1, 2, 2, 2];

/**
 * Decodes the group id and name from a Google Messages tr_id of the form "proto:<base64>". The
 * payload is a protobuf whose group sits at field path 1 -> 2 -> 2 -> 2 as
 * { 1: group id, 2: group name, 4: sip conference URI }; the name here is populated on many
 * messages whose address name segment is empty, so it is the fallback title. Returns
 * { groupId, name } (name "" when absent, neither HTML-escaped) or null when trId is not a
 * "proto:" value, is not decodable, or has no group id at that path. (A restored-then-backed-up
 * file carries "smsbr-" instead of "proto:" and so only loses this fallback.)
 */
function decodeRcsTransactionId(trId) {
    if (!trId || trId.indexOf(RCS_PROTO_PREFIX) != 0) {
        return null;
    }
    try {
        var binary = atob(trId.substring(RCS_PROTO_PREFIX.length));
        var message = new Uint8Array(binary.length);
        for (var i = 0; i < binary.length; i++) {
            message[i] = binary.charCodeAt(i);
        }
        for (var p = 0; p < RCS_TRANSACTION_ID_GROUP_PATH.length; p++) {
            message = protobufField(message, RCS_TRANSACTION_ID_GROUP_PATH[p]);
            if (!message) {
                return null;
            }
        }
        var decoder = new TextDecoder("utf-8", { fatal: true });
        var idBytes = protobufField(message, 1);
        var groupId = idBytes ? decoder.decode(idBytes).trim() : "";
        if (!groupId) {
            return null;
        }
        var nameBytes = protobufField(message, 2);
        return { groupId: groupId, name: nameBytes ? decoder.decode(nameBytes).trim() : "" };
    } catch (err) {
        return null; // not base64, not a well-formed protobuf, or not UTF-8
    }
}

/**
 * Returns the payload (Uint8Array) of the first length-delimited protobuf field numbered
 * fieldNumber in message, or null when absent. Varint, fixed64 and fixed32 fields are skipped;
 * anything malformed throws.
 */
function protobufField(message, fieldNumber) {
    var position = 0;
    while (position < message.length) {
        var tag = readVarint(message, position);
        position = tag.end;
        var number = Math.floor(tag.value / 8);
        switch (tag.value % 8) {
            case 0:
                position = readVarint(message, position).end;
                break;
            case 1:
                position += 8;
                break;
            case 2:
                var length = readVarint(message, position);
                position = length.end;
                var end = position + length.value;
                if (end > message.length) {
                    throw new Error("Truncated protobuf field");
                }
                if (number == fieldNumber) {
                    return message.subarray(position, end);
                }
                position = end;
                break;
            case 5:
                position += 4;
                break;
            default:
                throw new Error("Unsupported protobuf wire type");
        }
    }
    return null;
}

/** Reads a base-128 varint at position; returns { value, end } where end is the next position. */
function readVarint(message, position) {
    var value = 0;
    var multiplier = 1;
    while (true) {
        if (position >= message.length || multiplier > Number.MAX_SAFE_INTEGER) {
            throw new Error("Truncated protobuf varint");
        }
        var byte = message[position++];
        value += (byte & 0x7f) * multiplier;
        if ((byte & 0x80) == 0) {
            return { value: value, end: position };
        }
        multiplier *= 128;
    }
}

/**
 * Resolves an mms whose address attribute cannot be used as-is, once its <parts> have been read
 * (the parser must sit no later than its <addrs> block — see getAddrElementsInfo, which this
 * advances). Two cases reach here: an RCS @rcs.google.com placeholder address, and an mms with
 * **no address attribute at all** — some backups carry none (the app derives that attribute rather
 * than reading it from Android), and the <addr> elements are then the only record of who the
 * message was with. trId is the message's tr_id attribute (read before advancing). Returns:
 *  - address: the participants (sorted, "~"-joined, without insert-address-token or the decoded
 *    owner number), or the placeholder itself when there are no <addr>s. When there was no address
 *    attribute the owner is dropped too when ownerNumber is known — Android writes its real number
 *    in the <addr>s, not insert-address-token, so without it every recovered 1:1 thread would be
 *    labelled as a two-person group including the user
 *  - searchAddress: the conversation key — the group key when the address decodes, the normalised
 *    participant set when the address was derived (getDerivedAddressKey), otherwise
 *    getFixedNumber(address) (today's participant-set behaviour)
 *  - name: the group name, HTML-escaped, or the given contact name when there is none. The
 *    address's name segment wins; when it is empty the tr_id protobuf's name is used
 *  - groupName: that group name (HTML-escaped) or null, for updateContactList's
 *    "most recent name wins" rule
 *  - sender: the type 137 (FROM) <addr>, for the "Sender:" suffix on received messages
 *  - isGroup: whether to use that suffix — always true for an RCS placeholder, and for a derived
 *    address only when more than one other participant is left (isDerivedGroup), so a recovered
 *    1:1 thread does not name the only person it could be from
 *
 * ownerNumber is the device owner's own number (getDeviceOwnerNumber), used only when the address
 * was missing; a decodable RCS group carries its owner in the address instead.
 */
function resolveRcsGroup(parser, address, contactName, trId, ownerNumber) {
    var group = decodeRcsGroupAddress(address);
    var derived = !address; // no address attribute: the <addr> elements are all we have
    var info = getAddrElementsInfo(parser, group ? group.ownerNumber : (derived ? ownerNumber : null));
    var participants = info.address || address;
    var groupName = group && group.name ? htmlEscape(group.name) : null;
    if (!groupName) {
        var transaction = decodeRcsTransactionId(trId);
        if (transaction && transaction.name) {
            groupName = htmlEscape(transaction.name);
        }
    }
    return {
        address: participants,
        searchAddress: group ? RCS_GROUP_KEY_PREFIX + group.groupId
            : (derived && participants ? getDerivedAddressKey(participants) : getFixedNumber(participants)),
        name: groupName ? groupName : contactName,
        groupName: groupName,
        sender: info.sender,
        isGroup: derived ? isDerivedGroup(participants, info.ownerSeen) : true
    };
}

/**
 * Decodes an RFC 4648 base32 string (either case, optional "=" padding) to a UTF-8 string.
 * Returns null on any character outside the alphabet.
 */
function base32DecodeToString(input) {
    var chars = input.toLowerCase().replace(/=+$/, "");
    var bytes = [];
    var bits = 0;
    var value = 0;
    for (var i = 0; i < chars.length; i++) {
        var index = BASE32_ALPHABET.indexOf(chars.charAt(i));
        if (index < 0) {
            return null;
        }
        value = (value << 5) | index;
        bits += 5;
        if (bits >= 8) {
            bits -= 8;
            bytes.push((value >>> bits) & 0xff);
            value = value & ((1 << bits) - 1);
        }
    }
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
    } catch (err) {
        return null;
    }
}

/**
 * Returns the human-readable name of an RCS bot conversation (see RCS_BOT_ADDRESS), or null when
 * the address is not a bot address or cannot be decoded. Prefers the display-name segment
 * ("Google", "HM Revenue and Customs"); falls back to the bot id with "@" restored
 * ("google@rbm.goog") when that segment is empty. Not HTML-escaped.
 */
function decodeRcsBotName(address) {
    if (!isRcsBotAddress(address)) {
        return null;
    }
    var decoded = base32DecodeToString(address.substring(0, address.indexOf("@")));
    if (!decoded) {
        return null;
    }
    var segments = decoded.split(RCS_BOT_ADDRESS_SEPARATOR);
    if (segments.length > 1 && segments[1].trim()) {
        return segments[1].trim();
    }
    var botId = segments[0].replace(/__AT__/g, "@").trim();
    return botId ? botId : null;
}

/**
 * The contact name to show for a record: the backup's contact_name when it has one, otherwise the
 * decoded bot name for RCS bot addresses (Google Messages never resolves those to a contact, so the
 * backup carries "(Unknown)"). Returns the name HTML-escaped, as the backup's own names are.
 */
function getContactNameForAddress(address, contactName) {
    if ((!contactName || contactName == "(Unknown)") && isRcsBotAddress(address)) {
        var botName = decodeRcsBotName(address);
        if (botName) {
            return htmlEscape(botName);
        }
    }
    return contactName;
}

function fixNumber(numberString) {
    numberString = numberString.replace(/ |-|\)|\(/g, ""); //replace space, - , ( and )
    if (numberString.length > NUMBER_COMPARISION_LENGTH) {
        numberString = numberString.substring(numberString.length - NUMBER_COMPARISION_LENGTH);
    }
    return numberString;
}

/**
 * The conversation key for a group address — one derived from <addr> elements (an mms with no
 * address attribute) and equally one stored in the address attribute.
 *
 * Neither the ORDER of the participants nor the FORMAT of each number carries any meaning: Google
 * Messages shows "+1555...301~+1555...302", the same pair reversed, and the same pair written
 * without country codes as ONE thread. A stored address follows the threads table's recipient order
 * and whatever form each number happens to be saved in, so a file that merges backups — or one
 * restored onto another device and backed up again — carries several spellings of one thread. Keyed
 * verbatim they split: a six-message thread in the sample backup became five conversations.
 *
 * So every participant is normalised with fixNumber, de-duplicated and sorted before joining.
 * Addresses containing "@" are kept whole, as getFixedNumber does, so an email-to-MMS or RCS
 * address is never truncated to its last 8 characters. The result is itself a valid input (each
 * participant is already reduced), so re-keying a key is a no-op.
 *
 * Android parity: ContactNameHelper.fixNumber ? MissingMmsAddressResolver.getGroupComparisonKey.
 * Change the rule in both.
 */
function getDerivedAddressKey(address) {
    var participants = address.split("~").filter(function (participant) {
        return participant !== "";
    }).map(function (participant) {
        return participant.indexOf("@") > -1 ? participant : fixNumber(participant);
    }).filter(function (participant, index, all) {
        return all.indexOf(participant) === index; // one person listed in two forms is one person
    }).sort();
    return participants.length ? participants.join("~") : address;
}

/**
 * Adds a message to its conversation, creating the conversation on first sight. rcsGroup (from
 * resolveRcsGroup) is given for RCS placeholder messages: the conversation is then keyed on its
 * searchAddress rather than getFixedNumber(contactNumber), and because an RCS group's address —
 * and so the name and participants it carries — changes on every rename or contact-name change,
 * the most recent message that has a group name names the conversation and the most recent
 * message's participants are shown, whatever order the file is in.
 */
function updateContactList(contacts, contactNumber, messageDate, contactName, rcsGroup) {
    if (!contactNumber) {
        return;
    }
    let fixedNumber = rcsGroup ? rcsGroup.searchAddress : getFixedNumber(contactNumber);
    var contact = getContact(contacts, fixedNumber);

    if (contact == null) {
        contact = { name: contactName, number: contactNumber, firstDate: messageDate, lastDate: messageDate, count: 1, searchAddress: fixedNumber };
        if (rcsGroup && rcsGroup.groupName) {
            contact.groupNameDate = messageDate;
        }
        contacts.push(contact)
        contacts.sort(sortContactsBySearchAddress) // Sort it so that we can easily perform a binary search
    } else {
        if (contact.firstDate > messageDate) {
            contact.firstDate = messageDate;
        }
        if (rcsGroup && Number(messageDate) >= Number(contact.lastDate)) {
            contact.number = contactNumber;
        }
        if (contact.lastDate < messageDate) {
            contact.lastDate = messageDate;
        }
        if (rcsGroup && rcsGroup.groupName &&
            (contact.groupNameDate === undefined || Number(messageDate) >= Number(contact.groupNameDate))) {
            contact.name = rcsGroup.groupName;
            contact.groupNameDate = messageDate;
        }
        contact.count++;
    }
}

function addRecord(records, recordType, recordDate, recordContent, contactName, contactNumber) {
    var record = { type: recordType, date: recordDate, content: recordContent, name: contactName, number: contactNumber };
    records.push(record);
}

function areNumbersSame(first, second) {
    if (first == second) {
        return true;
    }

    first = getFixedNumber(first);
    second = getFixedNumber(second);

    if (first == second) {
        return true;
    }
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

function readAllConversations(file, sortOrder) {
    var parser = new KXmlParser();
    parser.setIgnoreBinaryData(true);
    parser.setInput(file);
    var eventType = parser.getEventType();
    var contacts = [];
    var recordCount = 10000;
    var recordIndex = -1;
    // Records counted into the conversation list. loadAllForCache keeps the same tally, so the
    // "All messages" total is identical whether or not caching is on; every record now lands in
    // some conversation (see the bucket addresses), so it also equals the sum of the rows below.
    var currentCount = 0;
    var fileContents = "";
    var fileFirstDate = Number.MAX_VALUE;
    var fileLastDate = 0;

    while (eventType != KXmlParser.END_DOCUMENT) {
        var name = null;
        switch (eventType) {
            case KXmlParser.START_TAG: {
                name = parser.getName();
                switch (name) {
                    case "smses":
                        fileContents = "messages";
                        var countString = parser.getAttributeValue("", "count");
                        if (countString) {
                            recordCount = parseInt(countString);
                        }
                        break;
                    case "calls":
                        var countString = parser.getAttributeValue("", "count");
                        if (countString) {
                            recordCount = parseInt(countString);
                        }
                        fileContents = name;
                        break;
                    case "sms":
                    case "mms":
                        recordIndex++;
                        var dateValue = parser.getAttributeValue("", "date");
                        if (dateValue) {
                            var address = parser.getAttributeValue("", "address");
                            var contactName = getContactNameForAddress(address, htmlEscape(parser.getAttributeValue("", "contact_name")));
                            var transactionId = parser.getAttributeValue("", "tr_id");
                            // Read before any helper advances the parser: a draft with no address
                            // goes to its own bucket below, and by then msg_box is out of reach.
                            var isDraft = isDraftMessageBox(parser.getAttributeValue("",
                                name == "mms" ? "msg_box" : "type"));
                            var rcsGroup = null;
                            if (name == "mms" && (isRcsGroupAddress(address) || !address)) {
                                // An RCS placeholder, or an mms with no address attribute at all (some
                                // backups carry none): either way the participants are in the <addr>
                                // elements. Reading them advances the parser past this mms, so all
                                // attributes of the mms element must already have been read above.
                                rcsGroup = resolveRcsGroup(parser, address, contactName, transactionId,
                                    address ? null : getDeviceOwnerNumber(file));
                                address = rcsGroup.address;
                                contactName = rcsGroup.name;
                            }
                            if (!address) { // a draft, or nothing derivable: gather it into a bucket
                                rcsGroup = null;
                                address = getBucketAddress(isDraft);
                                contactName = getBucketName(address);
                            }
                            updateContactList(contacts,
                                address,
                                dateValue,
                                contactName,
                                rcsGroup);
                            currentCount++;
                            if (fileFirstDate > dateValue) {
                                fileFirstDate = dateValue;
                            }
                            if (fileLastDate < dateValue) {
                                fileLastDate = dateValue;
                            }
                        }
                        postMessage({ name: "PROGRESS", current: recordIndex, total: recordCount });
                        break;
                    case "call":
                        recordIndex++;
                        var dateValue = parser.getAttributeValue("", "date");
                        if (dateValue) {
                            var callNumber = parser.getAttributeValue("", "number");
                            var callName = htmlEscape(parser.getAttributeValue("", "contact_name"));
                            if (!callNumber) { // a call with no number still belongs somewhere
                                callNumber = getBucketAddress(false);
                                callName = getBucketName(callNumber);
                            }
                            updateContactList(contacts,
                                callNumber,
                                dateValue,
                                callName);
                            currentCount++;
                            if (fileFirstDate > dateValue) {
                                fileFirstDate = dateValue;
                            }
                            if (fileLastDate < dateValue) {
                                fileLastDate = dateValue;
                            }
                        }
                        postMessage({ name: "PROGRESS", current: recordIndex, total: recordCount });
                        break;
                }
            }
        }
        eventType = getNextEventSafely(parser, function() {});
    }
    if (sortOrder == "Asc") {
        contacts.sort(sortContactsByLastDate);
    } else {
        contacts.sort(sortContactsByLastDateReverse);
    }
    var allContacts = { name: "All " + fileContents, number: "", firstDate: fileFirstDate, lastDate: fileLastDate, count: currentCount, searchAddress: "" };
    contacts.unshift(allContacts);
    postMessage({ name: "FINISHED_CONVERSATIONS", data: { file_contents: fileContents, file_contacts: contacts } });
}

async function loadAllForCache(file, sortOrder, loadMedia, startDate, endDate) {
    var parser = new KXmlParser();
    parser.setIgnoreBinaryData(!loadMedia);
    parser.setInput(file);
    var eventType = parser.getEventType();
    var contacts = [];
    var recordCount = 10000;
    var recordIndex = -1;
    var fileContents = "";
    var currentCount = 0;
    var fileFirstDate = Number.MAX_VALUE;
    var fileLastDate = 0;

    while (eventType != KXmlParser.END_DOCUMENT) {
        var name = null;
        switch (eventType) {
            case KXmlParser.START_TAG: {
                name = parser.getName();
                switch (name) {
                    case "smses":
                        fileContents = "messages";
                        var countString = parser.getAttributeValue("", "count");
                        if (countString) {
                            recordCount = parseInt(countString);
                        }
                        break;
                    case "calls":
                        var countString = parser.getAttributeValue("", "count");
                        if (countString) {
                            recordCount = parseInt(countString);
                        }
                        fileContents = name;
                        break;
                    case "sms":
                        recordIndex++;
                        var address = parser.getAttributeValue("", "address");
                        var dateValue = parser.getAttributeValue("", "date");
                        var nameValue = htmlEscape(parser.getAttributeValue("", "contact_name"));
                        if (dateValue && isDateInRange(dateValue, startDate, endDate)) {
                            if (fileFirstDate > dateValue) {
                                fileFirstDate = dateValue;
                            }
                            if (fileLastDate < dateValue) {
                                fileLastDate = dateValue;
                            }

                            var messageBox = parser.getAttributeValue("", "type");
                            var messageTypeDisplay = "";
                            switch (messageBox) {
                                case "1":
                                    messageTypeDisplay = "Received";
                                    break;
                                case "2":
                                    messageTypeDisplay = "Sent";
                                    break;
                                case "3":
                                    messageTypeDisplay = "Draft";
                                    break;
                                default:
                                    messageTypeDisplay = "Unknown";
                                    break;
                            }
                            if (!address) { // typically a draft, which has no recipient yet
                                address = getBucketAddress(isDraftMessageBox(messageBox));
                                nameValue = getBucketName(address);
                            }
                            updateContactList(contacts, address, dateValue, nameValue);

                            var record = {
                                type: messageTypeDisplay,
                                date: dateValue,
                                content: htmlEscape(parser.getAttributeValue("", "body")),
                                name: nameValue,
                                address: address,
                                searchAddress: getFixedNumber(address)
                            };
                            postMessage({ name: "ADD_CACHE", data: record });
                            currentCount++;
                        }
                        postMessage({ name: "PROGRESS", current: recordIndex, total: recordCount });
                        break;
                    case "mms":
                        recordIndex++;
                        var address = parser.getAttributeValue("", "address");
                        var dateValue = parser.getAttributeValue("", "date");
                        var nameValue = getContactNameForAddress(address, htmlEscape(parser.getAttributeValue("", "contact_name")));

                        if (dateValue && isDateInRange(dateValue, startDate, endDate)) {
                            if (fileFirstDate > dateValue) {
                                fileFirstDate = dateValue;
                            }
                            if (fileLastDate < dateValue) {
                                fileLastDate = dateValue;
                            }
                            var rcsGroup = null;
                            var isRcs = isRcsGroupAddress(address);
                            var derivedAddress = !address; // no address attribute: the <addr>s are all we have
                            var needsAddrLookup = isRcs || derivedAddress;
                            var transactionId = parser.getAttributeValue("", "tr_id");
                            var messageBox = parser.getAttributeValue("", "msg_box");
                            var messageTypeDisplay = "";
                            switch (messageBox) {
                                case "1":
                                    messageTypeDisplay = "Received";
                                    break;
                                case "2":
                                    messageTypeDisplay = "Sent";
                                    break;
                                case "3":
                                    messageTypeDisplay = "Draft";
                                    break;
                                default:
                                    messageTypeDisplay = "Unknown";
                                    break;
                            }

                            var messageType = parser.getAttributeValue("", "m_type");
                            var partBody;
                            if (messageType === "134") {
                                partBody = "**Message delivery receipt**";
                            } else {
                                try {
                                    partBody = loadMedia ? getPartBodyFull(parser, recordIndex) : getPartBody(parser, recordIndex); // must be done before parsing addr records for sender
                                } catch (err) {
                                    partBody = "**Unknown error trying to load attachment media**";
                                }
                            }

                            if (needsAddrLookup) { // <addr> elements follow <parts>; derive the real address now that the body is read
                                rcsGroup = resolveRcsGroup(parser, address, nameValue, transactionId,
                                    derivedAddress ? getDeviceOwnerNumber(file) : null);
                                address = rcsGroup.address;
                                nameValue = rcsGroup.name;
                                if (messageBox == "1" && rcsGroup.sender && rcsGroup.isGroup) { // received: show who sent it
                                    messageTypeDisplay = messageTypeDisplay + formatSender(rcsGroup.sender);
                                }
                            } else if (address.indexOf("~") > -1 && messageBox == "1") { // its a received group message, find the sender
                                messageTypeDisplay = messageTypeDisplay + getMmsSender(parser, 0);
                            }

                            if (!address) { // a draft, or no address attribute and no usable <addr>s
                                rcsGroup = null;
                                address = getBucketAddress(isDraftMessageBox(messageBox));
                                nameValue = getBucketName(address);
                            }
                            var record = {
                                type: messageTypeDisplay,
                                date: dateValue,
                                content: partBody,
                                name: nameValue,
                                address: address,
                                searchAddress: rcsGroup ? rcsGroup.searchAddress : getFixedNumber(address)
                            };
                            postMessage({ name: "ADD_CACHE", data: record });
                            currentCount++;
                            updateContactList(contacts, address, dateValue, nameValue, rcsGroup);
                        }
                        postMessage({ name: "PROGRESS", current: recordIndex, total: recordCount });
                        break;
                    case "call":
                        recordIndex++;
                        var address = parser.getAttributeValue("", "number");
                        var dateValue = parser.getAttributeValue("", "date");
                        var nameValue = htmlEscape(parser.getAttributeValue("", "contact_name"));

                        if (dateValue && isDateInRange(dateValue, startDate, endDate)) {
                            if (!address) { // a call with no number still belongs somewhere
                                address = getBucketAddress(false);
                                nameValue = getBucketName(address);
                            }
                            updateContactList(contacts, address, dateValue, nameValue);
                            if (fileFirstDate > dateValue) {
                                fileFirstDate = dateValue;
                            }
                            if (fileLastDate < dateValue) {
                                fileLastDate = dateValue;
                            }
                            var callType = parser.getAttributeValue("", "type");
                            var callTypeDisplay = "";
                            switch (callType) {
                                case "1":
                                    callTypeDisplay = "Incoming";
                                    break;
                                case "2":
                                    callTypeDisplay = "Outgoing";
                                    break;
                                case "3":
                                    callTypeDisplay = "Missed";
                                    break;
                                case "4":
                                    callTypeDisplay = "Voicemail";
                                    break;
                                case "5":
                                    callTypeDisplay = "Rejected";
                                    break;
                                case "6":
                                    callTypeDisplay = "Refused list";
                                    break;
                                default:
                                    callTypeDisplay = "Unknown";
                                    break;
                            }

                            var record = {
                                type: callTypeDisplay,
                                date: dateValue,
                                content: parser.getAttributeValue("", "duration") + " seconds",
                                name: nameValue,
                                address: address,
                                searchAddress: getFixedNumber(address)
                            };
                            postMessage({ name: "ADD_CACHE", data: record });
                            currentCount++;
                        }
                        postMessage({ name: "PROGRESS", current: recordIndex, total: recordCount });
                        break;
                }
            }
        }
        eventType = getNextEventSafely(parser, function() {});
    }
    if (sortOrder == "Asc") {
        contacts.sort(sortContactsByLastDate);
    } else {
        contacts.sort(sortContactsByLastDateReverse);
    }

    var allContacts = { name: "All " + fileContents, number: "", firstDate: fileFirstDate, lastDate: fileLastDate, count: currentCount, searchAddress: "" };
    contacts.unshift(allContacts);
    postMessage({ name: "FINISHED_CONVERSATIONS", data: { file_contents: fileContents, file_contacts: contacts } });
}

/**
 * Reads records from the file. This is used when caching is disabled.
 * @param {any} file The file
 * @param {any} contactNumber The contact number, if only loading records for a contact. Empty string if all records are to be loaded.
 * @param {any} sortOrder The sort order
 * @param {any} loadMedia If media should be loaded
 * @param {any} startDate Start Date, if filtering by date
 * @param {any} endDate End Date, if filtering by date
 */
function readAllRecords(file, contactNumber, sortOrder, loadMedia, startDate, endDate) {
    var parser = new KXmlParser();
    parser.setIgnoreBinaryData(false);
    parser.setInput(file);
    var eventType = parser.getEventType();

    var recordIndex = -1;
    var records = [];
    var recordCount = 10000;
    var loadAll = contactNumber == "";
    while (eventType != KXmlParser.END_DOCUMENT) {
        var name = null;
        switch (eventType) {
            case KXmlParser.START_TAG: {
                name = parser.getName();
                if (name == "smses" || name == "calls") {
                    var countString = parser.getAttributeValue("", "count");
                    if (countString) {
                        recordCount = parseInt(countString);
                    }
                } else if (name == "call") {
                    recordIndex++;
                    var number = parser.getAttributeValue("", "number");
                    var dateValue = parser.getAttributeValue("", "date");
                    if ((loadAll || areNumbersSame(contactNumber, number)) && isDateInRange(dateValue, startDate, endDate)) {
                        var callType = parser.getAttributeValue("", "type");
                        var callTypeDisplay = "";
                        switch (callType) {
                            case "1":
                                callTypeDisplay = "Incoming";
                                break;
                            case "2":
                                callTypeDisplay = "Outgoing";
                                break;
                            case "3":
                                callTypeDisplay = "Missed";
                                break;
                            case "4":
                                callTypeDisplay = "Voicemail";
                                break;
                            case "5":
                                callTypeDisplay = "Rejected";
                                break;
                            case "6":
                                callTypeDisplay = "Refused list";
                                break;
                            default:
                                callTypeDisplay = "Unknown";
                                break;
                        }
                        addRecord(records, callTypeDisplay, dateValue,
                            parser.getAttributeValue("", "duration") + " seconds",
                            htmlEscape(parser.getAttributeValue("", "contact_name")),
                            number);
                    }
                    postMessage({ name: "PROGRESS", current: recordIndex, total: recordCount });
                } else if (name == "sms") {
                    recordIndex++;
                    var address = parser.getAttributeValue("", "address");
                    var messageBox = parser.getAttributeValue("", "type");
                    if (!address) { // typically a draft: it lives in a bucket conversation
                        address = getBucketAddress(isDraftMessageBox(messageBox));
                    }
                    var dateValue = parser.getAttributeValue("", "date");
                    if ((loadAll || areNumbersSame(contactNumber, address)) && isDateInRange(dateValue, startDate, endDate)) {
                        var messageTypeDisplay = "";
                        switch (messageBox) {
                            case "1":
                                messageTypeDisplay = "Received";
                                break;
                            case "2":
                                messageTypeDisplay = "Sent";
                                break;
                            case "3":
                                messageTypeDisplay = "Draft";
                                break;
                            default:
                                messageTypeDisplay = "Unknown";
                                break;
                        }
                        addRecord(records, messageTypeDisplay, dateValue,
                            htmlEscape(parser.getAttributeValue("", "body")),
                            htmlEscape(parser.getAttributeValue("", "contact_name")),
                            address);
                    }
                    postMessage({ name: "PROGRESS", current: recordIndex, total: recordCount });
                } else if (name == "mms") {
                    recordIndex++;
                    var address = parser.getAttributeValue("", "address");
                    var dateValue = parser.getAttributeValue("", "date");
                    var nameValue = getContactNameForAddress(address, htmlEscape(parser.getAttributeValue("", "contact_name")));
                    var isRcs = isRcsGroupAddress(address);
                    var derivedAddress = !address; // no address attribute: the <addr>s are all we have
                    var needsAddrLookup = isRcs || derivedAddress;
                    var transactionId = needsAddrLookup ? parser.getAttributeValue("", "tr_id") : null;
                    // When the address has to come from the <addr> elements they are read after the body,
                    // so the contact filter can only be applied once the address has been derived below.
                    if (isDateInRange(dateValue, startDate, endDate) &&
                        (needsAddrLookup || loadAll || areNumbersSame(contactNumber, address))) {
                        var messageBox = parser.getAttributeValue("", "msg_box");
                        var messageTypeDisplay = "";
                        switch (messageBox) {
                            case "1":
                                messageTypeDisplay = "Received";
                                break;
                            case "2":
                                messageTypeDisplay = "Sent";
                                break;
                            case "3":
                                messageTypeDisplay = "Draft";
                                break;
                            default:
                                messageTypeDisplay = "Unknown";
                                break;
                        }

                        var messageType = parser.getAttributeValue("", "m_type");
                        var partBody;
                        if (messageType === "134") {
                            partBody = "**Message delivery receipt**";
                        } else {
                            try {
                                partBody = loadMedia ? getPartBodyFull(parser, recordIndex) : getPartBody(parser, recordIndex); // must be done before parsing addr records for sender
                            } catch (err) {
                                partBody = "**Unknown error trying to load attachment media**";
                            }
                        }

                        var searchAddress = null;
                        if (needsAddrLookup) { // <addr> elements follow <parts>; derive the real address now that the body is read
                            var rcsGroup = resolveRcsGroup(parser, address, nameValue, transactionId,
                                derivedAddress ? getDeviceOwnerNumber(file) : null);
                            address = rcsGroup.address;
                            nameValue = rcsGroup.name;
                            searchAddress = rcsGroup.searchAddress;
                            if (messageBox == "1" && rcsGroup.sender && rcsGroup.isGroup) { // received: show who sent it
                                messageTypeDisplay = messageTypeDisplay + formatSender(rcsGroup.sender);
                            }
                        } else if (address.indexOf("~") > -1 && messageBox == "1") { // its a received group message, find the sender
                            messageTypeDisplay = messageTypeDisplay + getMmsSender(parser, 0);
                        }
                        if (!address) { // a draft, or no address attribute and no usable <addr>s
                            address = getBucketAddress(isDraftMessageBox(messageBox));
                            searchAddress = null;
                        }

                        if (loadAll || contactNumber == searchAddress || areNumbersSame(contactNumber, address)) {
                            addRecord(records, messageTypeDisplay, dateValue,
                                partBody, nameValue, address);
                        }
                    }
                    postMessage({ name: "PROGRESS", current: recordIndex, total: recordCount });
                }
                break;
            }
        }
        eventType = getNextEventSafely(parser, function() {});
    }
    if (sortOrder == "Asc") {
        records.sort(sortDate);
    } else {
        records.sort(sortDateReverse);
    }
    postMessage({ name: "FINISHED_RECORDS", data: records });
}

/**
 * Advances the parser to the next event, retrying after each too-large binary attachment.
 * When readBinaryDataString() throws "Invalid string length", calls onTooLarge() then
 * skipToEndOfBinaryData() and tries again, so callers never see the raw RangeError.
 */
function getNextEventSafely(parser, onTooLarge) {
    while (true) {
        try {
            return parser.next();
        } catch (err) {
            if (err instanceof RangeError) {
                onTooLarge();
                parser.skipToEndOfBinaryData();
            } else {
                throw err;
            }
        }
    }
}

function getPartBodyFull(parser, messageIndex) {
    var messageBody = "";
    var partIndex = -1;
    var attachmentTooLargeShown = false;
    var onPartTooLarge = function () {
        partIndex++;
        if (!attachmentTooLargeShown) {
            attachmentTooLargeShown = true;
            if (messageBody.length > 0) messageBody += "<br/>";
            messageBody += "**Attachment media too large to load**";
        }
    };
    var eventType = getNextEventSafely(parser, onPartTooLarge);
    while (eventType != KXmlParser.END_DOCUMENT) {
        name = parser.getName();
        switch (eventType) {
            case KXmlParser.START_TAG: {
                if (name == "part") {
                    partIndex++;
                    var contentType = parser.getAttributeValue("", "ct");
                    if (!contentType) {
                        break;
                    }

                    switch (contentType) {
                        case "application/smil":
                            break;
                        case "text/plain":
                            if (messageBody.length > 0) {
                                messageBody += "<br/>";
                            }
                            messageBody += htmlEscape(parser.getAttributeValue("", "text"));
                            break;
                        default:
                            if (messageBody.length > 0) {
                                messageBody += "<br/>";
                            }
                            // show download link for items we can't display
                            if (contentType == "video/3gpp" ||
                                (contentType.indexOf("image") == -1 && contentType.indexOf("audio") == -1 && contentType.indexOf("video") == -1)) {
                                messageBody += "<a id=\"mmsMediaLink_" + messageIndex + "_" + partIndex + "\" href='javascript:showMedia(" + messageIndex + ", " + partIndex +
                                    ");'>Click to download " + contentType + " </a > " +
                                    "<div id=\"mmsMedia_" + messageIndex + "_" + partIndex + "\" style=\"visibility:hidden\"></div>";
                            } else {
                                var fileName = parser.getAttributeValue("", "cl");
                                messageBody += "<div id=\"mmsMedia_" + messageIndex + "_" + partIndex + "\">" +
                                    readBinaryDataInline(parser, contentType, messageIndex, partIndex, fileName) +
                                    "</div>";
                            }
                            break;
                    }
                } else if (name == "sms" || name == "mms") {
                    return "MMS content could not be loaded";
                }
                break;
            }
            case KXmlParser.END_TAG: {
                if (name == "sms" || name == "mms" || name == "parts") {
                    if (messageBody.length == 0) {
                        messageBody = "MMS content could not be loaded";
                    }
                    return messageBody;
                }
                break;
            }
        }

        eventType = getNextEventSafely(parser, onPartTooLarge);
    }
    if (messageBody.length == 0) {
        messageBody = "MMS content could not be loaded";
    }
    return messageBody;
}

function getPartBody(parser, messageIndex) {
    var messageBody = "";
    var partIndex = -1;
    var attachmentTooLargeShown = false;
    var onPartTooLarge = function () {
        partIndex++;
        if (!attachmentTooLargeShown) {
            attachmentTooLargeShown = true;
            if (messageBody.length > 0) messageBody += "<br/>";
            messageBody += "**Attachment media too large to load**";
        }
    };
    var eventType = getNextEventSafely(parser, onPartTooLarge);
    while (eventType != KXmlParser.END_DOCUMENT) {
        name = parser.getName();
        switch (eventType) {
            case KXmlParser.START_TAG: {
                if (name == "part") {
                    partIndex++;
                    var contentType = parser.getAttributeValue("", "ct");
                    if (!contentType) {
                        break;
                    }

                    switch (contentType) {
                        case "application/smil":
                            break;
                        case "text/plain":
                            if (messageBody.length > 0) {
                                messageBody += "<br/>";
                            }
                            messageBody += htmlEscape(parser.getAttributeValue("", "text"));
                            break;
                        default:
                            if (messageBody.length > 0) {
                                messageBody += "<br/>";
                            }
                            var fileAction = "load";
                            // show download link for items we can't display
                            if (contentType == "video/3gpp" ||
                                (contentType.indexOf("image") == -1 && contentType.indexOf("audio") == -1 && contentType.indexOf("video") == -1)) {
                                fileAction = "download";
                            }
                            messageBody += "<a id=\"mmsMediaLink_" + messageIndex + "_" + partIndex + "\" href='javascript:showMedia(" + messageIndex + ", " + partIndex +
                                ");'>Click to " + fileAction + " " + contentType + " </a > " +
                                "<div id=\"mmsMedia_" + messageIndex + "_" + partIndex + "\" style=\"visibility:hidden\"></div>";
                            break;
                    }
                } else if (name == "sms" || name == "mms") {
                    return "MMS content could not be loaded";
                }
                break;
            }
            case KXmlParser.END_TAG: {
                if (name == "sms" || name == "mms" || name == "parts") {
                    if (messageBody.length == 0) {
                        messageBody = "MMS content could not be loaded";
                    }
                    return messageBody;
                }
                break;
            }
        }
        eventType = getNextEventSafely(parser, onPartTooLarge);
    }
    if (messageBody.length == 0) {
        messageBody = "MMS content could not be loaded";
    }
    return messageBody;
}

// Resolver for the zip-path backpressure ack: the worker posts one MEDIA_PART and waits for
// the main thread's "mediaPartAck" before decoding the next part, so at most one decoded
// attachment is in flight at any time.
var pendingMediaAckResolve = null;

function waitForMediaPartAck() {
    return new Promise(function (resolve) {
        pendingMediaAckResolve = resolve;
    });
}

var crc32Table = null;

function crc32(bytes) {
    if (!crc32Table) {
        crc32Table = new Uint32Array(256);
        for (var n = 0; n < 256; n++) {
            var c = n;
            for (var k = 0; k < 8; k++) {
                c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
            }
            crc32Table[n] = c;
        }
    }
    var crc = 0xFFFFFFFF;
    for (var i = 0, len = bytes.length; i < len; i++) {
        crc = crc32Table[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
}

function base64ToBytes(base64) {
    // The data attribute may contain whitespace/newlines; atob throws on those.
    var clean = base64.replace(/\s+/g, "");
    if (typeof Uint8Array.fromBase64 === "function") {
        return Uint8Array.fromBase64(clean);
    }
    var binary = atob(clean);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0, len = binary.length; i < len; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

var MEDIA_EXTENSION_BY_TYPE = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/gif": ".gif",
    "image/bmp": ".bmp",
    "image/webp": ".webp",
    "video/mp4": ".mp4",
    "video/3gpp": ".3gp",
    "audio/amr": ".amr",
    "audio/mpeg": ".mp3",
    "audio/mp4": ".m4a",
    "audio/ogg": ".ogg",
    "text/x-vcard": ".vcf",
    "text/vcard": ".vcf"
};

function sanitizeMediaFileName(fileName, contentType) {
    if (!fileName || fileName == "null") {
        var extension = MEDIA_EXTENSION_BY_TYPE[contentType] || "";
        return "attachment" + extension;
    }
    // Strip characters that are illegal in file names (and path separators, so a crafted
    // cl attribute can't escape the target folder or break zip extraction).
    return fileName.replace(/[\\/:*?"<>|\x00-\x1F]/g, "_");
}

// Max number of attachment writes kept in flight at once on the File System Access path. The
// per-file createWritable()/close() round-trips overlap instead of running strictly serially,
// which is the main speed difference vs the in-memory zip path. Caps decoded buffers in memory.
var MAX_FSA_WRITES_IN_FLIGHT = 8;

// Writes one decoded attachment to the picked folder. On failure the file name is attached so the
// caller can report which attachment failed.
async function writeFileToFolder(mediaDirHandle, fileName, bytes) {
    try {
        var fileHandle = await mediaDirHandle.getFileHandle(fileName, { create: true });
        var writable = await fileHandle.createWritable();
        await writable.write(bytes);
        await writable.close();
    } catch (err) {
        err.mediaFileName = fileName;
        throw err;
    }
}

// True if a child entry with this name already exists under dirHandle. A missing entry throws
// NotFoundError (the only "free" outcome); any other error (e.g. TypeMismatchError when a file
// of that name exists) is treated as taken so we never collide.
async function mediaSubfolderExists(dirHandle, name) {
    try {
        await dirHandle.getDirectoryHandle(name);
        return true;
    } catch (err) {
        return err.name != "NotFoundError";
    }
}

async function loadAllMediaForDownload(file, contactNumber, startDate, endDate, dirHandle) {
    var parser = new KXmlParser();
    parser.setIgnoreBinaryData(false);
    parser.setInput(file);
    var eventType = parser.getEventType();

    var mediaCount = 0;
    var totalBytes = 0;
    var subfolderName = null;
    var sink;
    var drainSink = function () {}; // overridden by the FSA path to await outstanding writes
    var fsaWriteError = null;
    if (dirHandle) {
        // File System Access path: write each attachment straight to disk from the worker.
        // Use a subfolder so a whole-backup download doesn't splat files into the picked folder.
        // The name is uniquified ("media_x", "media_x (2)", ...) so a re-run never mixes its
        // output with files left over from a previous download.
        var baseFolderName = sanitizeMediaFileName("media_" + (file.name || "backup").replace(/\.[^.]*$/, ""), null);
        subfolderName = baseFolderName;
        var suffix = 2;
        while (await mediaSubfolderExists(dirHandle, subfolderName)) {
            if (suffix > 999) {
                // Pathological (hundreds of leftover folders): fall back to a timestamp so we
                // still never reuse an existing folder.
                subfolderName = baseFolderName + " (" + Date.now() + ")";
                break;
            }
            subfolderName = baseFolderName + " (" + suffix + ")";
            suffix++;
        }
        var mediaDirHandle = await dirHandle.getDirectoryHandle(subfolderName, { create: true });
        // Writing each file is dominated by createWritable()/close() latency (an atomic temp-file
        // commit). Doing that strictly one-at-a-time is far slower than the zip path, so we keep up
        // to MAX_FSA_WRITES_IN_FLIGHT writes running concurrently and only block parsing when the
        // pool is full. That caps decoded buffers held in memory while overlapping the commits.
        var inFlight = new Set();
        sink = function (fileName, bytes, date) {
            if (fsaWriteError) {
                throw fsaWriteError; // a previous write failed: surface it and stop scheduling more
            }
            var size = bytes.length;
            var writePromise = writeFileToFolder(mediaDirHandle, fileName, bytes).then(function () {
                mediaCount++;
                totalBytes += size;
            }, function (err) {
                if (!fsaWriteError) {
                    err.mediaFileName = fileName;
                    fsaWriteError = err;
                }
            });
            inFlight.add(writePromise);
            writePromise.finally(function () {
                inFlight.delete(writePromise);
            });
            if (inFlight.size >= MAX_FSA_WRITES_IN_FLIGHT) {
                return Promise.race(inFlight);
            }
        };
        drainSink = async function () {
            await Promise.all(inFlight);
            if (fsaWriteError) {
                throw fsaWriteError;
            }
        };
    } else {
        // Zip path: stream each part to the main thread (transferring the buffer, not
        // copying it) and wait for the ack so parts are never queued up in memory.
        sink = async function (fileName, bytes, date) {
            var partCrc = crc32(bytes);
            var size = bytes.length;
            var ackPromise = waitForMediaPartAck();
            postMessage({ name: "MEDIA_PART", data: { fileName: fileName, date: date, crc32: partCrc, size: size, buffer: bytes.buffer } }, [bytes.buffer]);
            await ackPromise;
            mediaCount++;
            totalBytes += size;
        };
    }

    var recordIndex = -1;
    var recordCount = 10000;
    var loadAll = contactNumber == "";
    while (eventType != KXmlParser.END_DOCUMENT) {
        var name = null;
        switch (eventType) {
            case KXmlParser.START_TAG: {
                name = parser.getName();
                if (name == "smses" || name == "calls") {
                    var countString = parser.getAttributeValue("", "count");
                    if (countString) {
                        recordCount = parseInt(countString);
                    }
                } else if (name == "call" || name == "sms") {
                    recordIndex++;
                    postMessage({ name: "PROGRESS", current: recordIndex, total: recordCount });
                } else if (name == "mms") {
                    recordIndex++;
                    var address = parser.getAttributeValue("", "address");
                    var dateValue = parser.getAttributeValue("", "date");
                    // Read while the mms element is still current: collectMediaParts and
                    // resolveRcsGroup below both advance the parser past its attributes.
                    var isDraft = isDraftMessageBox(parser.getAttributeValue("", "msg_box"));
                    var isRcs = isRcsGroupAddress(address);
                    var needsAddrLookup = isRcs || !address; // no address attribute: the <addr>s are all we have
                    // When the address has to come from the <addr> elements, which follow <parts>, the
                    // contact filter can only be applied once the parts have been read and the address
                    // derived below — mirror readAllRecords. Collect the parts first, then flush them
                    // to the sink only if this record matches the (possibly derived) address.
                    if (isDateInRange(dateValue, startDate, endDate) &&
                        (needsAddrLookup || loadAll || areNumbersSame(contactNumber, address))) {
                        var parts = collectMediaParts(parser, recordIndex);
                        var searchAddress = null;
                        if (needsAddrLookup) { // <addr> elements follow <parts>; derive the real address now
                            var rcsGroup = resolveRcsGroup(parser, address, null, null,
                                address ? null : getDeviceOwnerNumber(file));
                            address = rcsGroup.address;
                            searchAddress = rcsGroup.searchAddress;
                        }
                        if (!address) { // a draft, or no address attribute and no usable <addr>s
                            address = getBucketAddress(isDraft);
                            searchAddress = null;
                        }
                        if (loadAll || contactNumber == searchAddress || areNumbersSame(contactNumber, address)) {
                            for (var p = 0; p < parts.length; p++) {
                                await sink(parts[p].fileName, parts[p].bytes, dateValue);
                            }
                        }
                    }
                    postMessage({ name: "PROGRESS", current: recordIndex, total: recordCount });
                }
                break;
            }
        }
        eventType = parser.next();
    }
    await drainSink(); // wait for any outstanding FSA writes (no-op on the zip path)
    postMessage({ name: "ALL_MEDIA_DONE", data: { count: mediaCount, totalBytes: totalBytes, mode: dirHandle ? "fsa" : "zip", folderName: subfolderName } });
}

// Reads one message's <parts>, returning the downloadable (non-smil/non-text) parts as
// { fileName, bytes } objects. Returns at </parts> (leaving the parser just before <addrs>,
// so an RCS caller can then derive the address from the <addr> elements). At most one
// message's parts are held in memory; the caller streams them on to the sink afterwards.
function collectMediaParts(parser, messageIndex) {
    var eventType = parser.next();
    var partIndex = -1;
    var parts = [];
    while (eventType != KXmlParser.END_DOCUMENT) {
        var name = parser.getName();
        switch (eventType) {
            case KXmlParser.START_TAG: {
                if (name == "part") {
                    partIndex++;
                    var contentType = parser.getAttributeValue("", "ct");
                    if (!contentType) {
                        break;
                    }

                    switch (contentType) {
                        case "application/smil":
                        case "text/plain":
                            break;
                        default:
                            var fileName = parser.getAttributeValue("", "cl");
                            var body = parser.getAttributeValue("", "data");
                            if (body) {
                                var safeName = messageIndex + "_" + partIndex + "_" + sanitizeMediaFileName(fileName, contentType);
                                parts.push({ fileName: safeName, bytes: base64ToBytes(body) });
                            }
                            break;
                    }
                }
                break;
            }
            case KXmlParser.END_TAG: {
                if (name == "sms" || name == "mms" || name == "parts") {
                    return parts;
                }
                break;
            }
        }
        eventType = parser.next();
    }
    return parts;
}

/**
 * Reads the child <addr> elements of an MMS and returns { address, sender }:
 *  - address: the unique participant addresses (excluding the "insert-address-token" placeholder
 *    for the device owner and, when given, ownerNumber — the owner's real number as decoded from
 *    an RCS group address, which some messages list and others don't), sorted and joined with
 *    "~". Sorting is required so the same group of participants always produces the same key
 *    regardless of the order the <addr> elements appear in across messages — otherwise one
 *    conversation would split into several. Null if none found.
 *  - sender: the address of the type 137 (FROM) <addr>, i.e. who sent this message (null if absent).
 *  - ownerSeen: whether the device owner was among the <addr>s and so has been left out of
 *    address — either as insert-address-token or as the ownerNumber given. Tells a caller with a
 *    derived address whether "one participant left" means a 1:1 thread or a 1:1 plus the owner.
 *
 * Used for RCS messages whose address attribute is the @rcs.google.com placeholder. Like
 * getMmsSender, this advances the parser from its current position (so any attributes of the mms
 * element must already have been read), scanning until the end of the current message. The parser
 * must be positioned no later than the <addrs> block of the current message.
 */
function getAddrElementsInfo(parser, ownerNumber) {
    var addresses = [];
    var sender = null;
    var ownerSeen = false;
    var eventType = getNextEventSafely(parser, function () { });
    while (eventType != KXmlParser.END_DOCUMENT) {
        var name = parser.getName();
        if (eventType == KXmlParser.START_TAG) {
            if (name == "addr") {
                var address = parser.getAttributeValue("", "address");
                if (address == "insert-address-token" || (address && address == ownerNumber)) {
                    ownerSeen = true; // the device owner, left out of the participants
                } else if (address) {
                    if (addresses.indexOf(address) < 0) {
                        addresses.push(address);
                    }
                    if (parser.getAttributeValue("", "type") == "137") { // 137 = FROM (the sender)
                        sender = address;
                    }
                }
            } else if (name == "sms" || name == "mms") { // ran into the next record
                break;
            }
        } else if (eventType == KXmlParser.END_TAG) {
            if (name == "sms" || name == "mms" || name == "addrs") {
                break;
            }
        }
        eventType = getNextEventSafely(parser, function () { });
    }
    addresses.sort();
    return { address: addresses.length == 0 ? null : addresses.join("~"), sender: sender, ownerSeen: ownerSeen };
}

/**
 * The device owner's own number, so that an address derived entirely from <addr> elements (see
 * resolveRcsGroup) can leave it out. Backups that omit the address attribute often write the
 * owner's real number in the <addr>s rather than insert-address-token, and nothing in one record
 * says which participant it is — but it is always the FROM (137) <addr> of a sent message, so this
 * scans for the first sent mms that has one and stops there.
 *
 * Reading the file a second time is why this is lazy — nothing calls it until a record with no
 * address attribute is actually met, so ordinary backups never pay for it — and memoised on the
 * File, which the page keeps for every command until another file is chosen. A backup with no sent
 * mms at all costs one binary-skipped pass, once, and then keeps the owner in the derived
 * addresses: still consistent (the same participants come out whichever way a message went), just
 * noisier, with every 1:1 thread listing two people.
 */
var cachedOwnerNumberFile = null;
var cachedOwnerNumber = null;

function getDeviceOwnerNumber(file) {
    if (cachedOwnerNumberFile === file) {
        return cachedOwnerNumber;
    }
    var parser = new KXmlParser();
    parser.setIgnoreBinaryData(true);
    parser.setInput(file);
    var owner = null;
    var eventType = parser.getEventType();
    while (eventType != KXmlParser.END_DOCUMENT) {
        if (eventType == KXmlParser.START_TAG && parser.getName() == "mms" &&
            parser.getAttributeValue("", "msg_box") == "2") { // 2 = sent, so its FROM is the owner
            // Advances the parser past this record, which is fine: this scan owns it. A sent
            // record whose 137 is insert-address-token yields no sender, so the scan carries on.
            var sender = getAddrElementsInfo(parser, null).sender;
            if (sender) {
                owner = sender;
                break;
            }
        }
        eventType = getNextEventSafely(parser, function () { });
    }
    cachedOwnerNumberFile = file;
    cachedOwnerNumber = owner;
    return owner;
}

/**
 * Whether an address derived from <addr> elements (see resolveRcsGroup) describes a group rather
 * than a 1:1 thread — which is what decides whether a received message names its sender. When the
 * owner was among the <addr>s it has been left out of the participants, so the test is the same
 * "more than one participant" that a stored group address gets; when it was not (its number was
 * never found and the record spells it out), a 1:1 thread still has two.
 */
function isDerivedGroup(participants, ownerSeen) {
    if (!participants) {
        return false;
    }
    return participants.split("~").length > (ownerSeen ? 1 : 2);
}

/**
 * Formats the sender suffix appended to a received group/RCS message's type label, matching the
 * format produced by getMmsSender.
 */
function formatSender(address) {
    return "<br/><br/>" + "Sender: " + htmlEscape(address); // record.type is HTML
}

function getMmsSender(parser, messageIndex) {
    var eventType = parser.next();
    while (eventType != KXmlParser.END_DOCUMENT) {
        name = parser.getName();
        switch (eventType) {
            case KXmlParser.START_TAG: {
                if (name == "addr") {
                    var addressType = parser.getAttributeValue("", "type");
                    if (addressType == "137") {
                        var address = parser.getAttributeValue("", "address");
                        if (address != "insert-address-token") {
                            return formatSender(address);
                        }
                        return "";
                    }
                } else if (name == "sms" || name == "mms") {
                    return "";
                }
                break;
            }
            case KXmlParser.END_TAG: {
                if (name == "sms" || name == "mms" || name == "addrs") {
                    return "";
                }
                break;
            }
        }
        eventType = parser.next();
    }
    return "";
}

function loadBinaryContent(file, messageIndex, partIndex) {
    var parser = new KXmlParser();
    parser.setDeferBinaryDataProcessing(true);
    parser.setInput(file);
    var messageCount = -1;
    var partCount = -1;
    var eventType = parser.getEventType();
    while (eventType != KXmlParser.END_DOCUMENT && messageCount <= messageIndex) {
        var name;
        if (eventType == KXmlParser.START_TAG) {
            name = parser.getName();
            if (name == "sms" || name == "mms") {
                messageCount++;
            }
            if (messageIndex == messageCount && name == "part") {
                partCount++;
                if (partCount == partIndex) {
                    var contentType = parser.getAttributeValue("", "ct");
                    if (contentType != ""
                        && contentType != "application/smil"
                        && contentType != "text/plain") {
                        var fileName = parser.getAttributeValue("", "cl");
                        return readBinaryData(parser, fileName, contentType, messageIndex, partIndex);
                    }
                }
            }
        }
        eventType = parser.next();
    }
}

function readBinaryDataInline(parser, contentType, messageIndex, partIndex, fileName) {
    // Wrapped in backupViewerNoPrint (including the leading <br/>, so printing leaves no blank
    // line behind): a "Download" link is meaningless on paper.
    var downloadLink = "<span class=\"backupViewerNoPrint\"><br /> <a href='javascript:downloadContent(\"mmsMedia_" + messageIndex + "_" + partIndex + "\",\"" + fileName + "\",\"" + contentType + "\");'>Download</a></span>"
    if (contentType.indexOf("image") == 0) {
        return "<img class=\"backupViewerImage\" src=\"data:" + contentType + ";base64," + parser.getAttributeValue("", "data") + "\"/>" + downloadLink;
    }
    else if (contentType.indexOf("audio") == 0) {
        return "<audio controls  style=\"display:block;\" src=\"data:" + contentType + ";base64," + parser.getAttributeValue("", "data") + "\"></audio>" + downloadLink;
    } else if (contentType.indexOf("video") == 0) {
        if (contentType != "video/3gpp") {
            return "<video controls class=\"backupViewerVideo\"> <source type=\"" + contentType + "\" src=\"data:" + contentType + ";base64," + + parser.getAttributeValue("", "data") + "\"/></video>" + downloadLink;
        }
    }
    return "";
}

function readBinaryData(parser, fileName, contentType, messageIndex, partIndex) {
    try {
        if (contentType.indexOf("image") == 0) {
            postMessage({ name: "BINARY_DATA", data: "<img class=\"backupViewerImage\" src=\"data:" + contentType + ";base64," });
            postMessage({ name: "BINARY_DATA", data: parser.readBinaryDataString() });
            postMessage({ name: "BINARY_DATA", data: "\"/>" });
            postMessage({ name: "FINISHED_BINARY", data: { part_id: messageIndex + "_" + partIndex, file_name: fileName, content_type: contentType } });
        } else if (contentType.indexOf("audio") == 0) {
            postMessage({ name: "BINARY_DATA", data: "<audio controls style=\"display:block;\" src=\"data:" + contentType + ";base64," });
            postMessage({ name: "BINARY_DATA", data: parser.readBinaryDataString() });
            postMessage({ name: "BINARY_DATA", data: "\"></audio>" });
            postMessage({ name: "FINISHED_BINARY", data: { part_id: messageIndex + "_" + partIndex, file_name: fileName, content_type: contentType } });
        } else if (contentType.indexOf("video") == 0) {
            if (contentType == "video/3gpp") {
                //browsers can't show 3gp files
                parser.readAndSendBinaryDownloadDataToStream(contentType, messageIndex, partIndex, fileName);
            } else {
                postMessage({ name: "BINARY_DATA", data: "<video controls class=\"backupViewerVideo\"> <source type=\"" + contentType + "\" src=\"data:" + contentType + ";base64," });
                postMessage({ name: "BINARY_DATA", data: parser.readBinaryDataString() });
                postMessage({ name: "BINARY_DATA", data: "\"/></video>" });
                postMessage({ name: "FINISHED_BINARY", data: { part_id: messageIndex + "_" + partIndex, file_name: fileName, content_type: contentType } });
            }
        } else {
            //Unknown datatype, send to download
            parser.readAndSendBinaryDownloadDataToStream(contentType, messageIndex, partIndex, fileName);
        }
    } catch (err) {
        if (err instanceof RangeError) {
            parser.skipToEndOfBinaryData();
            postMessage({ name: "ATTACHMENT_TOO_BIG", data: { part_id: messageIndex + "_" + partIndex } });
        } else {
            throw err;
        }
    }
}

/**
    * A simple, pull based XML parser. This classe replaces the kXML 1 XmlParser class and the corresponding event classes.
    */
class KXmlParser {
    constructor() {
        this.relaxed = true;
        this.elementStack = new Array(16);
        this.nspStack = new Array(8);
        this.nspCounts = new Array(4);
        /**
         * Buffer for the current element being read
         */
        this.txtBuf = new Array(128);
        this.attributes = new Array(16);
        this.stackMismatch = 0;
        /**
        * A separate peek buffer seems simpler than managing wrap around in the first level read buffer
        */
        this.__peek = new Array(2);
        this.mIgnoreBinaryData = false;
        this.mDeferBinaryDataProcessing = false;
        this.mFoundBinaryData = false;
        this.processNsp = false;
        this.depth = 0;
        /**
         * The current position in the srcBuf where the next character will be read from
         */
        this.srcPos = 0;
        /**
         * The number of characters that have been read into srcBuf
         */
        this.srcCount = 0;
        /**
         * The position where the file reader will read next from
         */
        this.currentReadPosition = 0;
        /**
         * The current line in the file
         */
        this.line = 0;
        /**
         * The column on the current line in the file
         */
        this.column = 0;
        /**
         * The position in txtBuf that is being added
         */
        this.txtPos = 0;
        this.type = KXmlParser.START_DOCUMENT;
        this.__isWhitespace = false;
        this.degenerated = false;
        this.attributeCount = 0;
        this.peekCount = 0;
        this.wasCR = false;
        this.unresolved = false;
        this.token = false;
        this.srcBufferSize = 81920;
        /**
         * Buffer for processing the current chunk of data that has been read from the file
         */
        this.srcBuf = new Array(this.srcBufferSize);
        this.unicodeEmojiSupported = (typeof String.fromCodePoint === "function"); //some browsers like IE don't support this method
    }

    isProp(n1, prop, n2) {
        if (!(function (str, searchString, position) {
            if (position === void 0) { position = 0; }
            return str.substr(position, searchString.length) === searchString;
        })(n1, "http://xmlpull.org/v1/doc/"))
            return false;
        if (prop)
            return (n1.substring(42) === n2);
        else
            return (n1.substring(40) === n2);
    }

    adjustNsp() {
        var any = false;
        for (var i = 0; i < this.attributeCount << 2; i += 4) {
            var attrName = this.attributes[i + 2];
            var cut_1 = attrName.indexOf(':');
            var prefix = void 0;
            if (cut_1 !== -1) {
                prefix = attrName.substring(0, cut_1);
                attrName = attrName.substring(cut_1 + 1);
            }
            else if ((attrName === "xmlns")) {
                prefix = attrName;
                attrName = null;
            }
            else
                continue;
            if (!(prefix === "xmlns")) {
                any = true;
            }
            else {
                var j = (this.nspCounts[this.depth]++) << 1;
                this.nspStack = this.ensureCapacity(this.nspStack, j + 2);
                this.nspStack[j] = attrName;
                this.nspStack[j + 1] = this.attributes[i + 3];
                if (attrName != null && (this.attributes[i + 3] === ""))
                    this.error("illegal empty namespace");
                java.lang.System.arraycopy(this.attributes, i + 4, this.attributes, i, ((--this.attributeCount) << 2) - i);
                i -= 4;
            }
        }
        if (any) {
            for (var i = (this.attributeCount << 2) - 4; i >= 0; i -= 4) {
                var attrName = this.attributes[i + 2];
                var cut_2 = attrName.indexOf(':');
                if (cut_2 === 0 && !this.relaxed)
                    throw new Error("illegal attribute name: " + attrName + " at " + this);
                else if (cut_2 !== -1) {
                    var attrPrefix = attrName.substring(0, cut_2);
                    attrName = attrName.substring(cut_2 + 1);
                    var attrNs = this.getNamespace(attrPrefix);
                    if (attrNs == null && !this.relaxed)
                        throw new Error("Undefined Prefix: " + attrPrefix + " in " + this);
                    this.attributes[i] = attrNs;
                    this.attributes[i + 1] = attrPrefix;
                    this.attributes[i + 2] = attrName;
                }
            }
        }
        var cut = this.name.indexOf(':');
        if (cut === 0)
            this.error("illegal tag name: " + this.name);
        if (cut !== -1) {
            this.prefix = this.name.substring(0, cut);
            this.name = this.name.substring(cut + 1);
        }
        this.namespace = this.getNamespace(this.prefix);
        if (this.namespace == null) {
            if (this.prefix != null)
                this.error("undefined prefix: " + this.prefix);
            this.namespace = KXmlParser.NO_NAMESPACE;
        }
        return any;
    }

    ensureCapacity(arr, required) {
        return arr;
        //TODO see if this is needed
        //                    if (arr.length >= required)
        //                        return arr;
        //                    var bigger = new Array(required + 16);
        //                    java.lang.System.arraycopy(arr, 0, bigger, 0, arr.length);
        //                    return bigger;
    }

    error(desc) {
        if (this.relaxed) {
            if (this.__error == null)
                this.__error = "ERR: " + desc;
        }
        else
            this.exception(desc);
    }

    exception(desc) {
        throw (desc.length < 100 ? desc : desc.substring(0, 100) + "\n");
    }

    /**
    * common base for next and nextToken. Clears the state, except from txtPos and whitespace. Does not set the type variable
    */
    nextImpl() {
        if (this.currentFile == null)
            this.exception("No Input specified");
        if (this.type === KXmlParser.START_TAG && this.mFoundBinaryData) {
            // We found the binary data but we've been asked to read the next attribute, so lets skip to the end
            this.skipToEndOfBinaryData();
            this.mFoundBinaryData = false;
        }
        if (this.type === KXmlParser.END_TAG)
            this.depth--;
        while ((true)) {
            this.attributeCount = -1;
            if (this.degenerated) {
                this.degenerated = false;
                this.type = KXmlParser.END_TAG;
                return;
            }
            if (this.__error != null) {
                for (var i = 0; i < this.__error.length; i++)
                    this.push((this.__error.charAt(i)).charCodeAt(0));
                this.__error = null;
                this.type = KXmlParser.COMMENT;
                return;
            }
            if (this.relaxed && (this.stackMismatch > 0 || (this.peek(0) === -1 && this.depth > 0))) {
                var sp = (this.depth - 1) << 2;
                this.type = KXmlParser.END_TAG;
                this.namespace = this.elementStack[sp];
                this.prefix = this.elementStack[sp + 1];
                this.name = this.elementStack[sp + 2];
                if (this.stackMismatch !== 1)
                    this.__error = "missing end tag /" + this.name + " inserted";
                if (this.stackMismatch > 0)
                    this.stackMismatch--;
                return;
            }
            this.prefix = null;
            this.name = null;
            this.namespace = null;
            this.type = this.peekType();
            switch ((this.type)) {
                case KXmlParser.ENTITY_REF:
                    this.pushEntity();
                    return;
                case KXmlParser.START_TAG:
                    this.parseStartTag(false);
                    return;
                case KXmlParser.END_TAG:
                    this.parseEndTag();
                    return;
                case KXmlParser.END_DOCUMENT:
                    return;
                case KXmlParser.TEXT:
                    this.pushText(('<').charCodeAt(0), !this.token);
                    if (this.depth === 0) {
                        if (this.__isWhitespace)
                            this.type = KXmlParser.IGNORABLE_WHITESPACE;
                    }
                    return;
                default:
                    this.type = this.parseLegacy(this.token);
                    if (this.type !== KXmlParser.XML_DECL)
                        return;
            }
        }
    }

    parseLegacy(push) {
        var req = "";
        var term;
        var result;
        var prev = 0;
        this.read();
        var c = this.read();
        if (c === ('?').charCodeAt(0)) {
            if ((this.peek(0) === ('x').charCodeAt(0) || this.peek(0) === ('X').charCodeAt(0)) && (this.peek(1) === ('m').charCodeAt(0) || this.peek(1) === ('M').charCodeAt(0))) {
                if (push) {
                    this.push(this.peek(0));
                    this.push(this.peek(1));
                }
                this.read();
                this.read();
                if ((this.peek(0) === ('l').charCodeAt(0) || this.peek(0) === ('L').charCodeAt(0)) && this.peek(1) <= (' ').charCodeAt(0)) {
                    if (this.line !== 1 || this.column > 4)
                        this.error("PI must not start with xml");
                    this.parseStartTag(true);
                    if (this.attributeCount < 1 || !("version" === this.attributes[2]))
                        this.error("version expected");
                    this.version = this.attributes[3];
                    var pos = 1;
                    if (pos < this.attributeCount && ("encoding" === this.attributes[2 + 4])) {
                        this.encoding = this.attributes[3 + 4];
                        pos++;
                    }
                    if (pos < this.attributeCount && ("standalone" === this.attributes[4 * pos + 2])) {
                        var st = this.attributes[3 + 4 * pos];
                        if (("yes" === st))
                            this.standalone = true;
                        else if (("no" === st))
                            this.standalone = false;
                        else
                            this.error("illegal standalone value: " + st);
                        pos++;
                    }
                    if (pos !== this.attributeCount)
                        this.error("illegal xmldecl");
                    this.__isWhitespace = true;
                    this.txtPos = 0;
                    return KXmlParser.XML_DECL;
                }
            }
            term = ('?').charCodeAt(0);
            result = KXmlParser.PROCESSING_INSTRUCTION;
        }
        else if (c === ('!').charCodeAt(0)) {
            if (this.peek(0) === ('-').charCodeAt(0)) {
                result = KXmlParser.COMMENT;
                req = "--";
                term = ('-').charCodeAt(0);
            }
            else if (this.peek(0) === ('[').charCodeAt(0)) {
                result = KXmlParser.CDSECT;
                req = "[CDATA[";
                term = (']').charCodeAt(0);
                push = true;
            }
            else {
                result = KXmlParser.DOCDECL;
                req = "DOCTYPE";
                term = -1;
            }
        }
        else {
            this.error("illegal: <" + c);
            return KXmlParser.COMMENT;
        }
        for (var i = 0; i < req.length; i++)
            this.read(req.charAt(i));
        if (result === KXmlParser.DOCDECL)
            this.parseDoctype(push);
        else {
            while ((true)) {
                c = this.read();
                if (c === -1) {
                    this.error(KXmlParser.UNEXPECTED_EOF);
                    return KXmlParser.COMMENT;
                }
                if (push)
                    this.push(c);
                if ((term === ('?').charCodeAt(0) || c === term) && this.peek(0) === term && this.peek(1) === ('>').charCodeAt(0))
                    break;
                prev = c;
            }
            ;
            if (term === ('-').charCodeAt(0) && prev === ('-').charCodeAt(0))
                this.error("illegal comment delimiter: --->");
            this.read();
            this.read();
            if (push && term !== ('?').charCodeAt(0))
                this.txtPos--;
        }
        return result;
    }

    /**
        * precondition: &lt! consumed
        */
    parseDoctype(push) {
        var nesting = 1;
        var quoted = false;
        while ((true)) {
            var i = this.read();
            switch ((i)) {
                case -1:
                    this.error(KXmlParser.UNEXPECTED_EOF);
                    return;
                case ('\'').charCodeAt(0):
                    quoted = !quoted;
                    break;
                case ('<').charCodeAt(0):
                    if (!quoted)
                        nesting++;
                    break;
                case ('>').charCodeAt(0):
                    if (!quoted) {
                        if ((--nesting) === 0)
                            return;
                    }
                    break;
            }
            if (push)
                this.push(i);
        }
    }


    parseEndTag() {
        this.read();
        this.read();
        this.name = this.readName();
        this.skip();
        this.read('>');
        var sp = (this.depth - 1) << 2;
        if (this.depth === 0) {
            this.error("element stack empty");
            this.type = KXmlParser.COMMENT;
            return;
        }
        if (!(this.name === this.elementStack[sp + 3])) {
            this.error("expected: /" + this.elementStack[sp + 3] + " read: " + this.name);
            var probe = sp;
            while ((probe >= 0 && !(this.name.toLowerCase() === this.elementStack[probe + 3].toLowerCase()))) {
                this.stackMismatch++;
                probe -= 4;
            }
            ;
            if (probe < 0) {
                this.stackMismatch = 0;
                this.type = KXmlParser.COMMENT;
                return;
            }
        }
        this.namespace = this.elementStack[sp];
        this.prefix = this.elementStack[sp + 1];
        this.name = this.elementStack[sp + 2];
    }

    peekType() {
        switch ((this.peek(0))) {
            case -1:
                return KXmlParser.END_DOCUMENT;
            case ('&').charCodeAt(0):
                return KXmlParser.ENTITY_REF;
            case ('<').charCodeAt(0):
                switch ((this.peek(1))) {
                    case ('/').charCodeAt(0):
                        return KXmlParser.END_TAG;
                    case ('?').charCodeAt(0):
                    case ('!').charCodeAt(0):
                        return KXmlParser.LEGACY;
                    default:
                        return KXmlParser.START_TAG;
                }
            default:
                return KXmlParser.TEXT;
        }
    }

    get(pos) {
        return this.txtBuf.slice(pos, this.txtPos).join('');
    }

    push(c) {
        this.__isWhitespace = this.__isWhitespace && c <= (' ').charCodeAt(0);
        if (this.unicodeEmojiSupported && c >= 0x10000 && c <= 0x10ffff) {
            // A unicode emoji needs special treatment to be decoded back to a character
            this.txtBuf[this.txtPos++] = String.fromCodePoint(c);
        } else {
            this.txtBuf[this.txtPos++] = String.fromCharCode(c);
        }
    }

    /**
        * Sets name and attributes
        */
    parseStartTag(xmldecl) {
        this.mFoundBinaryData = false;
        if (!xmldecl)
            this.read();
        this.name = this.readName();
        this.attributeCount = 0;
        while ((true)) {
            this.skip();
            var c = this.peek(0);
            if (xmldecl) {
                if (c === ('?').charCodeAt(0)) {
                    this.read();
                    this.read('>');
                    return;
                }
            }
            else {
                if (c === ('/').charCodeAt(0)) {
                    this.degenerated = true;
                    this.read();
                    this.skip();
                    this.read('>');
                    break;
                }
                if (c === ('>').charCodeAt(0) && !xmldecl) {
                    this.read();
                    break;
                }
            }
            if (c === -1) {
                this.error(KXmlParser.UNEXPECTED_EOF);
                return;
            }
            var attrName = this.readName();
            if (attrName.length === 0) {
                this.error("attr name expected");
                break;
            }
            var i = (this.attributeCount++) << 2;
            this.attributes = this.ensureCapacity(this.attributes, i + 4);
            this.attributes[i++] = "";
            this.attributes[i++] = null;
            this.attributes[i++] = attrName;
            this.skip();
            if (this.peek(0) !== ('=').charCodeAt(0)) {
                this.error("Attr.value missing f. " + attrName);
                this.attributes[i] = "1";
            }
            else {
                this.read('=');
                this.skip();
                var delimiter = this.peek(0);
                if (delimiter !== ('\'').charCodeAt(0) && delimiter !== ('\"').charCodeAt(0)) {
                    this.error("attr value delimiter missing!");
                    delimiter = (' ').charCodeAt(0);
                }
                else
                    this.read();
                var p = this.txtPos;
                if (attrName === "data") {
                    if (this.mIgnoreBinaryData) {
                        this.skipToEndOfBinaryData();
                        this.attributes[i] = "";
                    }
                    else if (this.mDeferBinaryDataProcessing) {
                        // Mark that we've found the binary data. The nextImpl() can then check if it needs to skip or read it
                        this.mFoundBinaryData = true;
                        this.attributes[i] = "";
                        this.degenerated = true;
                        break;
                    }
                    else {
                        this.attributes[i] = this.readBinaryDataString();
                    }
                }
                else {
                    this.pushText(delimiter, true);
                    this.attributes[i] = this.get(p);
                    this.txtPos = p;
                }
                if (delimiter !== (' ').charCodeAt(0))
                    this.read();
            }
        }

        var sp = this.depth++ << 2;
        this.elementStack = this.ensureCapacity(this.elementStack, sp + 4);
        this.elementStack[sp + 3] = this.name;
        this.nspCounts[this.depth] = this.nspCounts[this.depth - 1];
        if (this.processNsp)
            this.adjustNsp();
        else
            this.namespace = "";
        this.elementStack[sp] = this.namespace;
        this.elementStack[sp + 1] = this.prefix;
        this.elementStack[sp + 2] = this.name;
    }

    /**
        * result: isWhitespace; if the setName parameter is set, the name of the entity is stored in "name"
        */
    pushEntity() {
        this.push(this.read());
        var pos = this.txtPos;
        while ((true)) {
            var c = this.read();
            if (c === (';').charCodeAt(0))
                break;
            if (c < 128 && (c < ('0').charCodeAt(0) || c > ('9').charCodeAt(0)) && (c < ('a').charCodeAt(0) || c > ('z').charCodeAt(0)) && (c < ('A').charCodeAt(0) || c > ('Z').charCodeAt(0)) && c !== ('_').charCodeAt(0) && c !== ('-').charCodeAt(0) && c !== ('#').charCodeAt(0)) {
                if (!this.relaxed) {
                    this.error("unterminated entity ref");
                }
                if (c !== -1)
                    this.push(c);
                return;
            }
            this.push(c);
        }

        var code = this.get(pos);
        this.txtPos = pos - 1;
        if (this.token && this.type === KXmlParser.ENTITY_REF) {
            this.name = code;
        }
        if (code.charAt(0) === '#') {
            var c = (code.charAt(1) === 'x' ? parseInt(code.substring(2), 16) : parseInt(code.substring(1)));
            this.push(c);
            return;
        }
        var result = this.entityMap[code];
        this.unresolved = result == null;
        if (this.unresolved) {
            if (!this.token)
                this.error("unresolved: &" + code + ";");
        }
        else {
            for (var i = 0; i < result.length; i++)
                this.push((result.charAt(i)).charCodeAt(0));
        }
    }

    /**
        * types:
        * '<': parse to any token (for nextToken ())
        * '"': parse to quote
        * ' ': parse to whitespace or '>'
        */
    pushText(delimiter, resolveEntities) {
        var next = this.peek(0);
        var cbrCount = 0;
        while ((next !== -1 && next !== delimiter)) {
            if (delimiter === (' ').charCodeAt(0))
                if (next <= (' ').charCodeAt(0) || next === ('>').charCodeAt(0))
                    break;
            if (next === ('&').charCodeAt(0)) {
                if (!resolveEntities)
                    break;
                this.pushEntity();
            }
            else if (next === ('\n').charCodeAt(0) && this.type === KXmlParser.START_TAG) {
                this.read();
                this.push((' ').charCodeAt(0));
            }
            else
                this.push(this.read());
            if (next === ('>').charCodeAt(0) && cbrCount >= 2 && delimiter !== (']').charCodeAt(0))
                this.error("Illegal: ]]>");
            if (next === (']').charCodeAt(0))
                cbrCount++;
            else
                cbrCount = 0;
            next = this.peek(0);
        }
    }

    read(c) {
        var _this = this;
        if (((typeof c === 'string') || c === null)) {
            var __args = Array.prototype.slice.call(arguments);
            return (function () {
                var a = _this.read();
                if (a !== c)
                    _this.error("expected: \'" + c + "\' actual: \'" + (String.fromCharCode(a)) + "\'");
            })();
        }
        else if (c === undefined) {
            return this.read$();
        }
        else
            throw new Error('invalid overload');
    }

    read$() {
        var result;
        if (this.peekCount === 0)
            result = this.peek(0);
        else {
            result = this.__peek[0];
            this.__peek[0] = this.__peek[1];
        }
        this.peekCount--;
        this.column++;
        if (result === ('\n').charCodeAt(0)) {
            this.line++;
            this.column = 1;
        }
        return result;
    }

    /**
    *Reads from the the file.
    //TODO make this asynchronous as the FileReader API is asynchronous
    */
    readFromFile() {
        var readEndPosition = this.currentReadPosition + this.srcBufferSize;
        if (readEndPosition > this.contentSize) {
            readEndPosition = this.contentSize;
        }
        var blob = this.currentFile.slice(this.currentReadPosition, readEndPosition);
        var textRead = this.fileReader.readAsText(blob);
        this.srcBuf = textRead.split("");
        // the next line should ideally be adding textRead.length to the currentReadPosition
        // but the length can be incorrect in some cases (dunno why). Using the size that we requested
        // works better so we are using srcBufferSize now.
        this.currentReadPosition = readEndPosition;
        return textRead.length;
    }

    /**
        * Does never read more than needed
        */
    peek(pos) {
        while ((pos >= this.peekCount)) {
            var nw = void 0;
            if (this.srcPos < this.srcCount)
                nw = (this.srcBuf[this.srcPos++]).charCodeAt(0);
            else {
                this.srcCount = this.readFromFile();
                if (this.srcCount <= 0)
                    nw = -1;
                else
                    nw = (this.srcBuf[0]).charCodeAt(0);
                this.srcPos = 1;
            }
            if (nw === ('\r').charCodeAt(0)) {
                this.wasCR = true;
                this.__peek[this.peekCount++] = ('\n').charCodeAt(0);
            }
            else {
                if (nw === ('\n').charCodeAt(0)) {
                    if (!this.wasCR)
                        this.__peek[this.peekCount++] = ('\n').charCodeAt(0);
                }
                else
                    this.__peek[this.peekCount++] = nw;
                this.wasCR = false;
            }
        }
        ;
        return this.__peek[pos];
    }

    readName() {
        var pos = this.txtPos;
        var c = this.peek(0);
        if ((c < ('a').charCodeAt(0) || c > ('z').charCodeAt(0)) && (c < ('A').charCodeAt(0) || c > ('Z').charCodeAt(0)) && c !== ('_').charCodeAt(0) && c !== (':').charCodeAt(0) && c < 192 && !this.relaxed)
            this.error("name expected");
        do {
            this.push(this.read());
            c = this.peek(0);
        } while (((c >= ('a').charCodeAt(0) && c <= ('z').charCodeAt(0)) || (c >= ('A').charCodeAt(0) && c <= ('Z').charCodeAt(0)) || (c >= ('0').charCodeAt(0) && c <= ('9').charCodeAt(0)) || c === ('_').charCodeAt(0) || c === ('-').charCodeAt(0) || c === (':').charCodeAt(0) || c === ('.').charCodeAt(0) || c >= 183));
        var result = this.get(pos);
        this.txtPos = pos;
        return result;
    }

    skip() {
        while ((true)) {
            var c = this.peek(0);
            if (c > (' ').charCodeAt(0) || c === -1)
                break;
            this.read();
        }
    }

    setInput(file) {
        this.fileReader = new FileReaderSync();
        this.currentFile = file;
        this.contentSize = file.size;
        this.currentReadPosition = 0;
        this.line = 1;
        this.column = 0;
        this.type = KXmlParser.START_DOCUMENT;
        this.name = null;
        this.namespace = null;
        this.degenerated = false;
        this.attributeCount = -1;
        this.encoding = null;
        this.version = null;
        this.standalone = null;
        if (file == null)
            return;
        this.srcPos = 0;
        this.srcCount = 0;
        this.peekCount = 0;
        this.depth = 0;
        this.entityMap = {};
        this.entityMap["amp"] = "&";
        this.entityMap["apos"] = "\'";
        this.entityMap["gt"] = ">";
        this.entityMap["lt"] = "<";
        this.entityMap["quot"] = "\"";
    }

    getFeature(feature) {
        if ((KXmlParser.FEATURE_PROCESS_NAMESPACES === feature))
            return this.processNsp;
        else if (this.isProp(feature, false, "relaxed"))
            return this.relaxed;
        else
            return false;
    }

    getInputEncoding() {
        return this.encoding;
    }

    defineEntityReplacementText(entity, value) {
        if (this.entityMap == null)
            throw new Error("entity replacement text must be defined after setInput!");
        this.entityMap[entity] = value;
    }

    getProperty(property) {
        if (this.isProp(property, true, "xmldecl-version"))
            return this.version;
        if (this.isProp(property, true, "xmldecl-standalone"))
            return this.standalone;
        if (this.isProp(property, true, "location"))
            return this.location != null ? this.location : this.currentFile.toString();
        return null;
    }

    getNamespaceCount(depth) {
        if (depth > this.depth)
            throw "java.lang.IndexOutOfBoundsException()";
        return this.nspCounts[depth];
    }

    getNamespacePrefix(pos) {
        return this.nspStack[pos << 1];
    }

    getNamespaceUri(pos) {
        return this.nspStack[(pos << 1) + 1];
    }

    getNamespace(prefix) {
        var _this = this;
        if (((typeof prefix === 'string') || prefix === null)) {
            var __args = Array.prototype.slice.call(arguments);
            return (function () {
                if (("xml" === prefix))
                    return "http://www.w3.org/XML/1998/namespace";
                if (("xmlns" === prefix))
                    return "http://www.w3.org/2000/xmlns/";
                for (var i = (_this.getNamespaceCount(_this.depth) << 1) - 2; i >= 0; i -= 2) {
                    if (prefix == null) {
                        if (_this.nspStack[i] == null)
                            return _this.nspStack[i + 1];
                    }
                    else if ((prefix === _this.nspStack[i]))
                        return _this.nspStack[i + 1];
                }
                return null;
            })();
        }
        else if (prefix === undefined) {
            return this.getNamespace$();
        }
        else
            throw new Error('invalid overload');
    }

    getDepth() {
        return this.depth;
    }

    getPositionDescription() {
        var buf = new java.lang.StringBuffer(this.type < KXmlParser.TYPES_$LI$().length ? KXmlParser.TYPES_$LI$()[this.type] : "unknown");
        buf.append(' ');
        if (this.type === KXmlParser.START_TAG || this.type === KXmlParser.END_TAG) {
            if (this.degenerated)
                buf.append("(empty) ");
            buf.append('<');
            if (this.type === KXmlParser.END_TAG)
                buf.append('/');
            if (this.prefix != null)
                buf.append("{" + this.namespace + "}" + this.prefix + ":");
            buf.append(this.name);
            var cnt = this.attributeCount << 2;
            for (var i = 0; i < cnt; i += 4) {
                buf.append(' ');
                if (this.attributes[i + 1] != null)
                    buf.append("{" + this.attributes[i] + "}" + this.attributes[i + 1] + ":");
                buf.append(this.attributes[i + 2] + "=\'" + this.attributes[i + 3] + "\'");
            }
            buf.append('>');
        }
        else if (this.type !== KXmlParser.IGNORABLE_WHITESPACE) {
            if (this.type !== KXmlParser.TEXT)
                buf.append(this.getText());
            else if (this.__isWhitespace)
                buf.append("(whitespace)");
            else {
                var text = this.getText();
                if (text.length > 16)
                    text = text.substring(0, 16) + "...";
                buf.append(text);
            }
        }
        buf.append("@" + this.line + ":" + this.column);
        if (this.location != null) {
            buf.append(" in ");
            buf.append(this.location);
        }
        else if (this.currentFile != null) {
            buf.append(" in ");
            buf.append(this.currentFile.toString());
        }
        return buf.toString();
    }

    getLineNumber() {
        return this.line;
    }

    getColumnNumber() {
        return this.column;
    }

    isWhitespace() {
        if (this.type !== KXmlParser.TEXT && this.type !== KXmlParser.IGNORABLE_WHITESPACE && this.type !== KXmlParser.CDSECT)
            this.exception(KXmlParser.ILLEGAL_TYPE);
        return this.__isWhitespace;
    }

    getText() {
        return this.type < KXmlParser.TEXT || (this.type === KXmlParser.ENTITY_REF && this.unresolved) ? null : this.get(0);
    }

    getTextCharacters(poslen) {
        if (this.type >= KXmlParser.TEXT) {
            if (this.type === KXmlParser.ENTITY_REF) {
                poslen[0] = 0;
                poslen[1] = this.name.length;
                return (this.name).split('');
            }
            poslen[0] = 0;
            poslen[1] = this.txtPos;
            return this.txtBuf;
        }
        poslen[0] = -1;
        poslen[1] = -1;
        return null;
    }

    getNamespace$() {
        return this.namespace;
    }

    getName() {
        return this.name;
    }

    getPrefix() {
        return this.prefix;
    }

    isEmptyElementTag() {
        if (this.type !== KXmlParser.START_TAG)
            this.exception(KXmlParser.ILLEGAL_TYPE);
        return this.degenerated;
    }

    getAttributeCount() {
        return this.attributeCount;
    }

    getAttributeType(index) {
        return "CDATA";
    }

    isAttributeDefault(index) {
        return false;
    }

    getAttributeNamespace(index) {
        if (index >= this.attributeCount)
            throw "java.lang.IndexOutOfBoundsException()";
        return this.attributes[index << 2];
    }

    getAttributeName(index) {
        if (index >= this.attributeCount)
            throw "java.lang.IndexOutOfBoundsException()";
        return this.attributes[(index << 2) + 2];
    }

    getAttributePrefix(index) {
        if (index >= this.attributeCount)
            throw "java.lang.IndexOutOfBoundsException()";
        return this.attributes[(index << 2) + 1];
    }

    getAttributeValue$int(index) {
        if (index >= this.attributeCount)
            throw "java.lang.IndexOutOfBoundsException()";
        return this.attributes[(index << 2) + 3];
    }

    getAttributeValue(namespace, name) {
        var _this = this;
        if (((typeof namespace === 'string') || namespace === null) && ((typeof name === 'string') || name === null)) {
            var __args = Array.prototype.slice.call(arguments);
            return (function () {
                for (var i = (_this.attributeCount << 2) - 4; i >= 0; i -= 4) {
                    if ((_this.attributes[i + 2] === name) && (namespace == null || (_this.attributes[i] === namespace)))
                        return _this.attributes[i + 3];
                }
                return null;
            })();
        }
        else if (((typeof namespace === 'number') || namespace === null) && name === undefined) {
            return this.getAttributeValue$int(namespace);
        }
        else
            throw new Error('invalid overload');
    }

    getEventType() {
        return this.type;
    }

    next() {
        this.txtPos = 0;
        this.__isWhitespace = true;
        var minType = 9999;
        this.token = false;
        do {
            this.nextImpl();
            if (this.type < minType)
                minType = this.type;
        } while ((minType > KXmlParser.ENTITY_REF || (minType >= KXmlParser.TEXT && this.peekType() >= KXmlParser.TEXT)));
        this.type = minType;
        if (this.type > KXmlParser.TEXT)
            this.type = KXmlParser.TEXT;
        return this.type;
    }

    nextToken() {
        this.__isWhitespace = true;
        this.txtPos = 0;
        this.token = true;
        this.nextImpl();
        return this.type;
    }

    nextTag() {
        this.next();
        if (this.type === KXmlParser.TEXT && this.__isWhitespace)
            this.next();
        if (this.type !== KXmlParser.END_TAG && this.type !== KXmlParser.START_TAG)
            this.exception("unexpected type");
        return this.type;
    }

    require(type, namespace, name) {
        if (type !== this.type || (namespace != null && !(namespace === this.getNamespace())) || (name != null && !(name === this.getName())))
            this.exception("expected: " + KXmlParser.TYPES_$LI$()[type] + " {" + namespace + "}" + name);
    }

    nextText() {
        if (this.type !== KXmlParser.START_TAG)
            this.exception("precondition: START_TAG");
        this.next();
        var result;
        if (this.type === KXmlParser.TEXT) {
            result = this.getText();
            this.next();
        }
        else
            result = "";
        if (this.type !== KXmlParser.END_TAG)
            this.exception("END_TAG expected");
        return result;
    }

    setFeature(feature, value) {
        if ((KXmlParser.FEATURE_PROCESS_NAMESPACES === feature))
            this.processNsp = value;
        else if (this.isProp(feature, false, "relaxed"))
            this.relaxed = value;
        else
            this.exception("unsupported feature: " + feature);
    }

    setProperty(property, value) {
        if (this.isProp(property, true, "location"))
            this.location = value;
        else
            throw ("unsupported property: " + property);
    }

    /**
        * Skip sub tree that is currently porser positioned on. <br>
        * NOTE: parser must be on START_TAG and when funtion returns parser will be positioned on corresponding END_TAG.
        */
    skipSubTree() {
        this.require(KXmlParser.START_TAG, null, null);
        var level = 1;
        while ((level > 0)) {
            var eventType = this.next();
            if (eventType === KXmlParser.END_TAG) {
                --level;
            }
            else if (eventType === KXmlParser.START_TAG) {
                ++level;
            }
        }
        ;
    }

    /**
        * Specifies if the binary data (in the attribute "data") should be ignored while reading
        * @param ignore true if should be ignored, false otherwise
        */
    setIgnoreBinaryData(ignore) {
        this.mIgnoreBinaryData = ignore;
    }

    /**
        * Specifies if the processing of the binary data (in the attribute "data") should be deferred
        * @param defer true if should be deferred, false otherwise
        */
    setDeferBinaryDataProcessing(defer) {
        this.mDeferBinaryDataProcessing = defer;
    }

    /**
        * Reads the binary data and posts that as a message
        * WARNING! This should only be used for reading/writing the binary data
        * with the DeferBinaryDataProcessing flag
        * @throws IOException
        */
    readAndSendBinaryDownloadDataToStream(contentType, messageIndex, partIndex, fileName) {
        var base64Content = this.readBinaryDataString();
        postMessage({ name: "BINARY_DATA_DOWNLOAD", data: "data:" + contentType + ";base64," + base64Content, file_name: fileName });
        postMessage({ name: "BINARY_DATA_DOWNLOAD_INITIATED", data: messageIndex + "_" + partIndex });
    }

    /**
     * Counts the UTF-8 byte length of a string. The binary fast path slices the file by BYTES, but the
     * parser tracks CHARACTER positions, so we need this to convert between the two.
     */
    utf8ByteLength(str) {
        if (typeof TextEncoder === "function") {
            return new TextEncoder().encode(str).length;
        }
        var bytes = 0;
        for (var i = 0; i < str.length; i++) {
            var code = str.charCodeAt(i);
            if (code < 0x80) {
                bytes += 1;
            } else if (code < 0x800) {
                bytes += 2;
            } else if (code >= 0xD800 && code <= 0xDBFF) {
                // High surrogate of a surrogate pair -> 4 UTF-8 bytes; skip the trailing low surrogate.
                bytes += 4;
                i++;
            } else {
                bytes += 3;
            }
        }
        return bytes;
    }

    /**
     * Returns the file BYTE offset of the current parse position (the next character to be read).
     * currentReadPosition is the byte offset of the end of the current buffer, and srcBuf[srcPos..srcCount]
     * are the characters still buffered ahead of us, so subtracting their UTF-8 byte length yields the byte
     * offset of srcPos. This is correct whether the file fits in one buffer or spans many, and regardless of
     * any multi-byte UTF-8 characters earlier in the file. (peekCount is always 0 when this is called.)
     */
    currentBytePosition() {
        var bufferedRemainder = this.srcBuf.slice(this.srcPos, this.srcCount).join('');
        return this.currentReadPosition - this.utf8ByteLength(bufferedRemainder);
    }

    /**
     *  Loads the content of the data attribute directly into a string, rather than parsing each character
     */
    readBinaryDataString() {
        var stringRead = "";

        // Find the byte start position of the attribute in the file and read till we find the end double-quotes
        var readStartPosition = this.currentBytePosition();
        do {
            var readEndPosition = readStartPosition + this.srcBufferSize;
            if (readEndPosition > this.contentSize) {
                readEndPosition = this.contentSize;
            }
            var blob = this.currentFile.slice(readStartPosition, readEndPosition);
            var textRead = this.fileReader.readAsText(blob);
            var indexOfEndQuotes = textRead.indexOf('\"');
            if (indexOfEndQuotes > -1 || readEndPosition >= this.contentSize) {

                // Found the quotes, that means the end of the attribute
                // Append the last bit of the attribute
                stringRead = stringRead.concat(textRead.substring(0, indexOfEndQuotes))

                // Reset the current start position so the rest of the data is read after the end of the binary data
                this.currentReadPosition = readStartPosition + indexOfEndQuotes + 1;

                // Adjust the column position, assuming the whole binary data is on 1 single line
                this.column += stringRead.length + 1;

                // set the start of attribute to 0
                this.txtPos = 0;

                // Discard the stale character buffer and force the next peek() to refill from the file at
                // currentReadPosition (a byte offset). The old srcBuf is char-indexed and no longer aligns.
                this.srcCount = 0;
                this.srcPos = 0;
                return stringRead;
            }
            else {
                // Append the read data and move to the next chunk
                stringRead = stringRead.concat(textRead);
                readStartPosition = readStartPosition + textRead.length;
            }
        } while (true);
    }

    /**
    * Skips to the end of the binary data so that the next attribute can be read.
    * This is faster than normal skipTo call as it doesn't parse individual characters.
    */
    skipToEndOfBinaryData() {
        var binaryDataCount = 0;

        // See readBinaryDataString()/currentBytePosition() for why the character position must be
        // converted to a byte offset before slicing the file.
        var readStartPosition = this.currentBytePosition();
        do {
            var readEndPosition = readStartPosition + this.srcBufferSize;
            if (readEndPosition > this.contentSize) {
                readEndPosition = this.contentSize;
            }
            var blob = this.currentFile.slice(readStartPosition, readEndPosition);
            var textRead = this.fileReader.readAsText(blob);
            var indexOfEndQuotes = textRead.indexOf('\"');
            if (indexOfEndQuotes > -1 || readEndPosition >= this.contentSize) {

                // Found the quotes, that means the end of the attribute
                // Count the last bit of the attribute
                binaryDataCount += indexOfEndQuotes;

                // Reset the current start position so the rest of the data is read after the end of the binary data
                this.currentReadPosition = readStartPosition + indexOfEndQuotes + 1;

                // Adjust the column position, assuming the whole binary data is on 1 single line
                this.column += binaryDataCount + 1;

                // set the start of attribute to 0
                this.txtPos = 0;

                // Discard the stale character buffer and force the next peek() to refill from the file at
                // currentReadPosition (a byte offset). The old srcBuf is char-indexed and no longer aligns.
                this.srcCount = 0;
                this.srcPos = 0;
                return;
            }
            else {
                // Count the read data and move to the next chunk
                binaryDataCount += textRead.length;
                readStartPosition = readStartPosition + textRead.length;
            }
        } while (true);
    }
}

/**
* This constant represents the default namespace (empty string "")
*/
KXmlParser.NO_NAMESPACE = "";

/**
* Signalize that parser is at the very beginning of the document
* and nothing was read yet.
* This event type can only be observed by calling getEvent()
* before the first call to next(), nextToken, or nextTag()</a>).
*
* @see #next
* @see #nextToken
*/
KXmlParser.START_DOCUMENT = 0;

/**
* Logical end of the xml document. Returned from getEventType, next()
* and nextToken()
* when the end of the input document has been reached.
* <p><strong>NOTE:</strong> subsequent calls to
* <a href="#next()">next()</a> or <a href="#nextToken()">nextToken()</a>
* may result in exception being thrown.
*
* @see #next
* @see #nextToken
*/
KXmlParser.END_DOCUMENT = 1;

/**
* Returned from getEventType(),
* <a href="#next()">next()</a>, <a href="#nextToken()">nextToken()</a> when
* a start tag was read.
* The name of start tag is available from getName(), its namespace and prefix are
* available from getNamespace() and getPrefix()
* if <a href='#FEATURE_PROCESS_NAMESPACES'>namespaces are enabled</a>.
* See getAttribute* methods to retrieve element attributes.
* See getNamespace* methods to retrieve newly declared namespaces.
*
* @see #next
* @see #nextToken
* @see #getName
* @see #getPrefix
* @see #getNamespace
* @see #getAttributeCount
* @see #getDepth
* @see #getNamespaceCount
* @see #getNamespace
* @see #FEATURE_PROCESS_NAMESPACES
*/
KXmlParser.START_TAG = 2;

/**
* Returned from getEventType(), <a href="#next()">next()</a>, or
* <a href="#nextToken()">nextToken()</a> when an end tag was read.
* The name of start tag is available from getName(), its
* namespace and prefix are
* available from getNamespace() and getPrefix().
*
* @see #next
* @see #nextToken
* @see #getName
* @see #getPrefix
* @see #getNamespace
* @see #FEATURE_PROCESS_NAMESPACES
*/
KXmlParser.END_TAG = 3;

/**
* Character data was read and will is available by calling getText().
* <p><strong>Please note:</strong> <a href="#next()">next()</a> will
* accumulate multiple
* events into one TEXT event, skipping IGNORABLE_WHITESPACE,
* PROCESSING_INSTRUCTION and COMMENT events,
* In contrast, <a href="#nextToken()">nextToken()</a> will stop reading
* text when any other event is observed.
* Also, when the state was reached by calling next(), the text value will
* be normalized, whereas getText() will
* return unnormalized content in the case of nextToken(). This allows
* an exact roundtrip without changing line ends when examining low
* level events, whereas for high level applications the text is
* normalized appropriately.
*
* @see #next
* @see #nextToken
* @see #getText
*/
KXmlParser.TEXT = 4;

/**
* A CDATA sections was just read;
* this token is available only from calls to <a href="#nextToken()">nextToken()</a>.
* A call to next() will accumulate various text events into a single event
* of type TEXT. The text contained in the CDATA section is available
* by calling getText().
*
* @see #nextToken
* @see #getText
*/
KXmlParser.CDSECT = 5;

/**
* An entity reference was just read;
* this token is available from <a href="#nextToken()">nextToken()</a>
* only. The entity name is available by calling getName(). If available,
* the replacement text can be obtained by calling getText(); otherwise,
* the user is responsible for resolving the entity reference.
* This event type is never returned from next(); next() will
* accumulate the replacement text and other text
* events to a single TEXT event.
*
* @see #nextToken
* @see #getText
*/
KXmlParser.ENTITY_REF = 6;

/**
* Ignorable whitespace was just read.
* This token is available only from <a href="#nextToken()">nextToken()</a>).
* For non-validating
* parsers, this event is only reported by nextToken() when outside
* the root element.
* Validating parsers may be able to detect ignorable whitespace at
* other locations.
* The ignorable whitespace string is available by calling getText()
*
* <p><strong>NOTE:</strong> this is different from calling the
* isWhitespace() method, since text content
* may be whitespace but not ignorable.
*
* Ignorable whitespace is skipped by next() automatically; this event
* type is never returned from next().
*
* @see #nextToken
* @see #getText
*/
KXmlParser.IGNORABLE_WHITESPACE = 7;

/**
* An XML processing instruction declaration was just read. This
* event type is available only via <a href="#nextToken()">nextToken()</a>.
* getText() will return text that is inside the processing instruction.
* Calls to next() will skip processing instructions automatically.
* @see #nextToken
* @see #getText
*/
KXmlParser.PROCESSING_INSTRUCTION = 8;

/**
* An XML comment was just read. This event type is this token is
* available via <a href="#nextToken()">nextToken()</a> only;
* calls to next() will skip comments automatically.
* The content of the comment can be accessed using the getText()
* method.
*
* @see #nextToken
* @see #getText
*/
KXmlParser.COMMENT = 9;

/**
* An XML document type declaration was just read. This token is
* available from <a href="#nextToken()">nextToken()</a> only.
* The unparsed text inside the doctype is available via
* the getText() method.
*
* @see #nextToken
* @see #getText
*/
KXmlParser.DOCDECL = 10;

/**
* This feature determines whether the parser processes
* namespaces. As for all features, the default value is false.
* <p><strong>NOTE:</strong> The value can not be changed during
* parsing an must be set before parsing.
*
* @see #getFeature
* @see #setFeature
*/
KXmlParser.FEATURE_PROCESS_NAMESPACES = "http://xmlpull.org/v1/doc/features.html#process-namespaces";

/**
* This feature determines whether namespace attributes are
* exposed via the attribute access methods. Like all features,
* the default value is false. This feature cannot be changed
* during parsing.
*
* @see #getFeature
* @see #setFeature
*/
KXmlParser.FEATURE_REPORT_NAMESPACE_ATTRIBUTES = "http://xmlpull.org/v1/doc/features.html#report-namespace-prefixes";

/**
* This feature determines whether the document declaration
* is processed. If set to false,
* the DOCDECL event type is reported by nextToken()
* and ignored by next().
*
* If this feature is activated, then the document declaration
* must be processed by the parser.
*
* <p><strong>Please note:</strong> If the document type declaration
* was ignored, entity references may cause exceptions
* later in the parsing process.
* The default value of this feature is false. It cannot be changed
* during parsing.
*
* @see #getFeature
* @see #setFeature
*/
KXmlParser.FEATURE_PROCESS_DOCDECL = "http://xmlpull.org/v1/doc/features.html#process-docdecl";

/**
* If this feature is activated, all validation errors as
* defined in the XML 1.0 specification are reported.
* This implies that FEATURE_PROCESS_DOCDECL is true and both, the
* internal and external document type declaration will be processed.
* <p><strong>Please Note:</strong> This feature can not be changed
* during parsing. The default value is false.
*
* @see #getFeature
* @see #setFeature
*/
KXmlParser.FEATURE_VALIDATION = "http://xmlpull.org/v1/doc/features.html#validation";

KXmlParser.UNEXPECTED_EOF = "Unexpected EOF";

KXmlParser.ILLEGAL_TYPE = "Wrong event type";

KXmlParser.LEGACY = 999;

KXmlParser.XML_DECL = 998;

KXmlParser.EXPORT_BUFFER_SIZE = 2048;
