const { DownloaderHelper } = require('node-downloader-helper');
import fs from 'fs';
import {
    DOWNLOAD_COMPLETED_COUNT, checkFileSizeConsistency,
    incrementDownloadCompleted, incrementDownloadFailed, incrementDownloadInError
} from "./utils";
import { extractGoogleDriveId } from '../../mirror/GoogleDriveUtilsCommonCode';
import { getGoogleDriveInstance } from '../googleapi/service/CreateGoogleDrive';
import * as path from 'path';
import { updateEntryForGDriveUploadHistory, _updateEmbeddedFileByFileName } from '../../services/GdriveDownloadRecordService';
import { DownloadHistoryStatus } from '../../utils/constants';
import { limitCountAndSanitizeFileNameWithoutExt } from '../../services/fileUtilsService';
import { updateArchiveDownloadItemStatus } from '../../services/ArchiveDownloadMonitorService';
import { SHORTCUT_MIME_TYPE } from '../googleapi/_utils/constants';
import { resolveGoogleDriveShortcut } from '../googleapi/_utils/GoogleDriveUtil';

const drive = getGoogleDriveInstance();
const MAX_FILENAME_LENGTH = 220;

// Ensures the filename is unique within the given directory by appending " (n)" before the extension.
const ensureUniqueFileNameAsync = async (dir: string, originalName: string): Promise<string> => {
    const ext = path.extname(originalName);
    const base = path.basename(originalName, ext);
    let candidate = originalName;
    let counter = 1;
    // Loop until a filename does not exist
    // Uses async access to avoid blocking the event loop
    while (true) {
        try {
            await fs.promises.access(path.join(dir, candidate));
            // exists -> create next candidate
            candidate = `${base} (${counter})${ext}`;
            counter++;
        } catch (e: any) {
            if (e && e.code === 'ENOENT') {
                // does not exist -> good to use
                return candidate;
            }
            // Unexpected error -> rethrow
            throw e;
        }
    }
};
export const downloadFileFromGoogleDrive = async (driveLinkOrFolderId: string,
    destPath: string,
    fileName: string = "",
    fileSizeRaw = "0",
    gDriveDownloadTaskId: string = "",
    runIdWithIndex = "",
    googleDrivePath: string = "") => {
    console.log(`downloadFileFromGoogleDrive ${driveLinkOrFolderId}`)
    const result = await downloadGDriveFileUsingGDriveApi(driveLinkOrFolderId, destPath,
        fileName, fileSizeRaw, gDriveDownloadTaskId, runIdWithIndex, googleDrivePath);
    return result;
}

export const downloadFileFromUrl = async (
    fileDumpFolder: string,
    downloadUrl: string,
    fileName: string,
    dataLength: number,
    fileSizeRaw = "0", downloadCounterController = "",
    runId: string = "", commonRunId: string = "") => {
    console.log(`downloadFileFromUrl ${downloadUrl} to ${fileDumpFolder}`)
    console.log(`all params: 
       fileDumpFolder: ${fileDumpFolder} 
       downloadUrl: ${downloadUrl}
       fileName: ${fileName}
       dataLength: ${dataLength}
       fileSizeRaw: ${fileSizeRaw}
       downloadCounterController: ${downloadCounterController}
       
       `)
    fileName = await ensureUniqueFileNameAsync(fileDumpFolder, fileName);

    const dl = new DownloaderHelper(downloadUrl, fileDumpFolder, { fileName: fileName });//
    let _result: { success?: boolean, status?: string, error?: string } = {};
    try {
        await new Promise((resolve, reject) => {
            dl.on('end', async () => {
                const index = `(${DOWNLOAD_COMPLETED_COUNT(downloadCounterController) + 1}${dataLength > 0 ? "/" + dataLength : ""})`;
                console.log(`${index}. Downloaded ${fileName}`);
                _result = await checkFileSizeConsistency(fileDumpFolder, fileName, fileSizeRaw, downloadCounterController);
                if (_result?.success) {
                    incrementDownloadCompleted(downloadCounterController);
                    _result = {
                        "status": `Downloaded ${fileName} to ${fileDumpFolder}`,
                        success: true
                    };
                    if (runId) {
                        await updateArchiveDownloadItemStatus(runId, downloadUrl, fileName, 'success', undefined, `Downloaded successfully`, path.join(fileDumpFolder, fileName));
                    }
                }
                resolve(_result);
            });

            dl.on('error', async (err) => {
                try {
                    try {
                        dl.stop();
                    } catch (e) { } // ignore stop errors

                    incrementDownloadInError(downloadCounterController);
                    if (err.code === 'ECONNRESET') {
                        console.error('Connection reset by peer');
                    }
                    console.log(`Download Failed ${fileName} ` + err.message);
                    _result = {
                        success: false,
                        error: `Failed download of ${fileName} to ${fileDumpFolder} with ${err.message}`
                    };
                    if (runId) {
                        await updateArchiveDownloadItemStatus(runId, downloadUrl, fileName, 'failed', err.message, `Download failed: ${err.message}`, path.join(fileDumpFolder, fileName));
                    }
                } catch (e: any) {
                    console.error("Unhandled error inside dl.on('error'): " + e.message);
                } finally {
                    resolve(_result);
                }
            });

            dl.start().catch((err) => {
                console.error("dl.start() rejected with error: " + err.message);
                // If the start Promise rejects before emitting 'error', ensure we don't hang eternally.
                // Resolving false result if not already resolved.
                if (!_result.error) {
                    _result = {
                        success: false,
                        error: `Failed to start download of ${fileName} to ${fileDumpFolder} with ${err.message}`
                    };
                    resolve(_result);
                }
            });
        });
    } catch (err) {
        console.error(`downloadFileFromUrl err  ${JSON.stringify(err)}`);
        incrementDownloadInError(downloadCounterController);
        _result = {
            success: false,
            "error": `Failed download try/catch for ${fileName} to ${fileDumpFolder} with ${JSON.stringify(_result)}`
        };
        console.error(`downloadFileFromUrl result set to ${JSON.stringify(_result)}`);
    }
    console.log(`downloadFileFromUrl _result ${JSON.stringify(_result)}`);
    return _result;
}

import pRetry from 'p-retry';

export const downloadGDriveFileUsingGDriveApi = async (
    driveLinkOrFileID: string,
    destPath: string,
    fileName: string = "",
    fileSizeRaw: string = "0",
    gDriveDownloadTaskId: string = "",
    runIdWithIndex: string = "",
    googleDrivePath: string = ""
): Promise<{ status: string; success: boolean; destPath: string, error?: string }> => {
    const fileId = extractGoogleDriveId(driveLinkOrFileID);
    console.log(`downloadGDriveFileUsingGDriveApi ${driveLinkOrFileID} ${fileId} to ${destPath}`);

    if (!fileId) {
        const errorMessage = `Invalid Google Drive link(${driveLinkOrFileID}) or File ID(${fileId})`;
        console.error(errorMessage);
        return { status: errorMessage, success: false, error: errorMessage, destPath };
    }

    try {
        return await pRetry(async () => {
            const fileMetadata = await drive.files.get({ fileId, fields: 'name,mimeType,shortcutDetails(targetId,targetMimeType)', supportsAllDrives: true });
            let effectiveFileId = fileId;
            let mimeType = fileMetadata.data.mimeType;
            let resolvedName = fileMetadata.data.name;
            if (mimeType === SHORTCUT_MIME_TYPE) {
                const resolved = await resolveGoogleDriveShortcut(fileMetadata.data, drive);
                if (resolved?.id) {
                    console.log(`downloadGDriveFileUsingGDriveApi: resolved shortcut ${fileId} to ${resolved.id} (${resolved.name})`);
                    effectiveFileId = resolved.id;
                    mimeType = resolved.mimeType || mimeType;
                    resolvedName = resolved.name || resolvedName;
                }
            }
            fileName = fileName || resolvedName;
            if (fileName.length > MAX_FILENAME_LENGTH) {
                console.log(`fileName length is ${fileName.length}, and now will be reduced to ${MAX_FILENAME_LENGTH}.`);
                fileName = limitCountAndSanitizeFileNameWithoutExt(fileName, MAX_FILENAME_LENGTH);
            }
            const filePath = path.join(destPath, fileName);

            const res = await updateEntryForGDriveUploadHistory(gDriveDownloadTaskId,
                `started d/l of ${fileName}`,
                DownloadHistoryStatus.Queued);

            if (!res.success) {
                // If DB update fails, we might not want to retry the whole download, but let's throw to be safe or handle it.
                // For now, let's treat it as a failure that triggers retry if transient.
                throw new Error(`Failed to update entry for ${fileName}: ${res.error}`);
            }


            const exportMimeMap = {
                'application/vnd.google-apps.document': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                'application/vnd.google-apps.spreadsheet': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                'application/vnd.google-apps.presentation': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
            };

            const exportMimeType = exportMimeMap[mimeType];
            let response;

            if (exportMimeType) {
                response = await drive.files.export({ fileId: effectiveFileId, mimeType: exportMimeType }, { responseType: 'stream' });
            } else if (!mimeType.startsWith('application/vnd.google-apps.')) {
                response = await drive.files.get({ fileId: effectiveFileId, alt: 'media' }, { responseType: 'stream' });
            } else {
                throw new Error(`Unsupported Google-native MIME type: ${mimeType}`);
            }

            const dest = fs.createWriteStream(filePath);

            response.data.pipe(dest);

            await new Promise((resolve, reject) => {
                response.data.on('error', (error) => {
                    dest.destroy();
                    reject(error);
                });
                dest.on('finish', () => {
                    dest.close();
                    resolve(null);
                });
                dest.on('error', (error) => {
                    dest.destroy();
                    reject(error);
                });
            });

            console.log(`Download complete for "${fileName}"`);
            const fileConsistency = await checkFileSizeConsistency(destPath, fileName, fileSizeRaw, runIdWithIndex);
            const result = fileSizeRaw ? fileConsistency : { success: true };

            if (result?.success) {
                incrementDownloadCompleted(runIdWithIndex);
                await _updateEmbeddedFileByFileName(gDriveDownloadTaskId, fileName, DownloadHistoryStatus.Completed, `completed d/l of ${fileName}`, destPath, driveLinkOrFileID, googleDrivePath);
                return { status: `Downloaded ${fileName} to ${destPath}`, success: true, destPath };
            } else {
                // Throw error to trigger retry
                throw new Error(`File Consistency Check Failed for download ${fileName} to ${destPath}`);
            }
        }, {
            retries: 3,
            onFailedAttempt: async (error) => {
                console.log(`Attempt ${error.attemptNumber} failed. There are ${error.retriesLeft} retries left. Error: ${error.message}`);
                // Optional: Update DB to show retry status?
                // For now, just log.
            }
        });

    } catch (error) {
        const errorContext = `Error during (${JSON.stringify(error)}) d/l for ${fileName}`;
        console.error(`${errorContext}:`, error.message);
        if (runIdWithIndex) {
            incrementDownloadInError(runIdWithIndex);
        }
        await _updateEmbeddedFileByFileName(gDriveDownloadTaskId, fileName, DownloadHistoryStatus.Failed, `${errorContext}: ${error.message}`, destPath, driveLinkOrFileID, googleDrivePath);
        return {
            status: `${errorContext}: ${error.message}`,
            success: false,
            error: `${errorContext}: ${error.message}`,
            destPath
        };
    }
};

//pnpm run downloadPdf