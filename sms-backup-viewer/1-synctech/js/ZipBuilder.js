/**
 * Minimal store-only (no compression) zip writer with a constant-memory profile.
 *
 * Each added file contributes a small Uint8Array header plus a Blob *reference* to its data;
 * the final archive is a single new Blob([...]) composed from those pieces. Blob composition
 * never copies the data and browsers back large Blobs with disk storage, so building a
 * multi-GB archive keeps the JS heap at roughly the size of one attachment. Compression is
 * deliberately STORE: MMS media (jpeg/mp4/...) is already compressed.
 *
 * Classic zip limits apply (no Zip64): callers must roll over to a new archive before
 * 4 GB total or 65535 entries — see currentSize/entryCount.
 */

var ZIP_LOCAL_HEADER_SIGNATURE = 0x04034b50;
var ZIP_CENTRAL_HEADER_SIGNATURE = 0x02014b50;
var ZIP_END_OF_CENTRAL_SIGNATURE = 0x06054b50;
var ZIP_VERSION = 20; // 2.0 — STORE method
var ZIP_FLAG_UTF8_NAMES = 0x0800;

/**
 * Converts a millisecond timestamp to MS-DOS date/time (local time).
 * DOS dates can't represent years before 1980; invalid input falls back to "now".
 */
function toDosDateTime(timestampMs) {
    var date = new Date(timestampMs);
    if (isNaN(date.getTime())) {
        date = new Date();
    }
    if (date.getFullYear() < 1980) {
        date = new Date(1980, 0, 1);
    }
    var dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
    var dosDate = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
    return { time: dosTime, date: dosDate };
}

function createZipBuilder() {
    var parts = [];   // interleaved header Uint8Arrays and data Blobs, in archive order
    var central = []; // per-entry metadata for the central directory
    var offset = 0;   // running byte offset == archive size so far
    var encoder = new TextEncoder();

    function writeUint16(view, position, value) {
        view.setUint16(position, value, true);
    }

    function writeUint32(view, position, value) {
        view.setUint32(position, value, true);
    }

    return {
        get currentSize() {
            return offset;
        },
        get entryCount() {
            return central.length;
        },

        /**
         * Adds one already-decoded file. buffer is an ArrayBuffer, crc32 the CRC of its
         * bytes, size its byte length, date a millisecond-timestamp string/number.
         */
        addFile: function (entry) {
            var nameBytes = encoder.encode(entry.fileName);
            var dos = toDosDateTime(parseInt(entry.date));

            var header = new Uint8Array(30 + nameBytes.length);
            var view = new DataView(header.buffer);
            writeUint32(view, 0, ZIP_LOCAL_HEADER_SIGNATURE);
            writeUint16(view, 4, ZIP_VERSION);
            writeUint16(view, 6, ZIP_FLAG_UTF8_NAMES);
            writeUint16(view, 8, 0); // method: STORE
            writeUint16(view, 10, dos.time);
            writeUint16(view, 12, dos.date);
            writeUint32(view, 14, entry.crc32);
            writeUint32(view, 18, entry.size); // compressed size == uncompressed (STORE)
            writeUint32(view, 22, entry.size);
            writeUint16(view, 26, nameBytes.length);
            writeUint16(view, 28, 0); // extra field length
            header.set(nameBytes, 30);

            parts.push(header);
            parts.push(new Blob([entry.buffer]));
            central.push({
                nameBytes: nameBytes,
                crc32: entry.crc32,
                size: entry.size,
                dosTime: dos.time,
                dosDate: dos.date,
                localHeaderOffset: offset
            });
            offset += header.length + entry.size;
        },

        /** Appends the central directory + end record and returns the archive Blob. */
        finalize: function () {
            var centralDirOffset = offset;
            var centralDirSize = 0;
            for (var i = 0; i < central.length; i++) {
                var record = central[i];
                var header = new Uint8Array(46 + record.nameBytes.length);
                var view = new DataView(header.buffer);
                writeUint32(view, 0, ZIP_CENTRAL_HEADER_SIGNATURE);
                writeUint16(view, 4, ZIP_VERSION); // version made by
                writeUint16(view, 6, ZIP_VERSION); // version needed
                writeUint16(view, 8, ZIP_FLAG_UTF8_NAMES);
                writeUint16(view, 10, 0); // method: STORE
                writeUint16(view, 12, record.dosTime);
                writeUint16(view, 14, record.dosDate);
                writeUint32(view, 16, record.crc32);
                writeUint32(view, 20, record.size);
                writeUint32(view, 24, record.size);
                writeUint16(view, 28, record.nameBytes.length);
                // extra length, comment length, disk number, internal attrs: all 0
                writeUint32(view, 38, 0); // external attributes
                writeUint32(view, 42, record.localHeaderOffset);
                header.set(record.nameBytes, 46);
                parts.push(header);
                centralDirSize += header.length;
            }

            var endRecord = new Uint8Array(22);
            var endView = new DataView(endRecord.buffer);
            writeUint32(endView, 0, ZIP_END_OF_CENTRAL_SIGNATURE);
            // disk numbers (4-6): 0
            writeUint16(endView, 8, central.length);
            writeUint16(endView, 10, central.length);
            writeUint32(endView, 12, centralDirSize);
            writeUint32(endView, 16, centralDirOffset);
            // comment length: 0
            parts.push(endRecord);

            return new Blob(parts, { type: "application/zip" });
        }
    };
}
