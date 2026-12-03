import mongoose from 'mongoose';
import GDriveDownload, { QuickStatus } from '../models/GDriveDownloadHistory';
import { GLOBAL_SERVER_NAME } from '../db/connection';
import { DownloadHistoryStatus } from '../utils/constants';

const GDRIVE_DOWNLOAD_HISTORY_PATH = `${GLOBAL_SERVER_NAME}/gDriveDownloadRoute`;

export const insertEntryForGDriveUploadHistory =
  async (driveLinkOrFolderId: string,
    profileOrPath: string, fileType: string,
    fileDumpFolder: string,
    gDriveRootFolder: string,
    ignoreFolder: string,
    folderInfix: string,
    msg: string,
    runId: string,
    commonRunId: string = "") => {
    const insertInDB = await fetch(`${GDRIVE_DOWNLOAD_HISTORY_PATH}/createGDriveDownload`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          googleDriveLink: driveLinkOrFolderId,
          profileNameOrAbsPath: profileOrPath,
          downloadType: fileType,
          fileDumpFolder,
          msg,
          gDriveRootFolder,
          ignoreFolder,
          folderInfix,
          files: [],
          runId,
          commonRunId
        })
      }
    )
    if (!insertInDB.ok) {
      console.log(`Failed to create GDriveDownload:`, fileDumpFolder);
      return "0";
    }
    else {
      const responseData = await insertInDB.json();
      const gDriveDownloadTaskId = responseData._id;
      console.log(`gDriveDownloadTaskId: ${JSON.stringify(gDriveDownloadTaskId)}`);
      return gDriveDownloadTaskId;
    }
  }

export const updateTotalFileCountForGDriveUploadHistory =
  async (gDriveDownloadTaskId: string, totalCount: number) => {
    try {
      const gDriveDownload = await GDriveDownload.findById(gDriveDownloadTaskId);
      if (!gDriveDownload) {
        console.log(`updateTotalFileCountForGDriveUploadHistory/${gDriveDownloadTaskId}:GDriveDownload not found`);
        return;
      }
      else {
        gDriveDownload.totalCount = totalCount;
        await gDriveDownload.save();
        console.log(`updateTotalFileCountForGDriveUploadHistory: Updated totalCount to ${totalCount} for ${gDriveDownloadTaskId}`);
      }
    }
    catch (e) {
      console.error(`updateTotalFileCountForGDriveUploadHistory/${gDriveDownloadTaskId}: ${JSON.stringify(e)}`);
    }
  }

export const updateEntryForGDriveUploadHistory = async (gDriveDownloadTaskId: string,
  msg: string,
  status: DownloadHistoryStatus,
  quickStatus: QuickStatus = {},
  totalCount: number = -1) => {

  const params = { msg, status };
  if (quickStatus?.status?.length) {
    params['quickStatus'] = quickStatus;
  }
  if (totalCount >= 0) {
    params['totalCount'] = totalCount;
  }

  console.log(`params ${params} quickStatus${JSON.stringify(quickStatus)}`);
  let success = false;
  let error = "";
  try {
    const response = await fetch(`${GDRIVE_DOWNLOAD_HISTORY_PATH}/updateGDriveDownload/${gDriveDownloadTaskId}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(params)
      }
    );
    if (!response.ok) {
      console.log(`updateGDriveDownload/HTTP error! status: ${response.status}`);
    }
    success = true;
    console.log(`updateEntryForGDriveUploadHistory/${msg}/
      ${status}/
      ${JSON.stringify(quickStatus)} with ${JSON.stringify(response)}`);
  } catch (error) {
    console.error(`updateEntryForGDriveUploadHistory:error/${msg}/${status}: ${JSON.stringify(error)}`);
    error = JSON.stringify(error);
  }
  return {
    success,
    status,
    msg,
    error,
    quickStatus
  };
};

export const _updateEmbeddedFileByFileName = async (gDriveDownloadTaskId: string,
  fileName: string,
  status: string,
  msg: string,
  filePath: string = "",
  googleDriveLink: string = "",
  googleDrivePath: string = "") => {
  const params = setParams(msg, status, fileName, filePath, googleDriveLink, googleDrivePath);
  console.log(`_updateEmbeddedFileByFileName/1/with 
    ${JSON.stringify(params)}`);
  try {
    const response = await fetch(`${GDRIVE_DOWNLOAD_HISTORY_PATH}/updateEmbeddedFileByFileNameV2/${gDriveDownloadTaskId}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(params)
      }
    );
    if (!response.ok) {
      console.log(`_updateEmbeddedFileByFileName:HTTP error! status: ${response.status} `, fileName);
      const errorText = await response.text();
      console.log(`_updateEmbeddedFileByFileName:Error details: ${errorText}`);
    } else {
      console.log(`_updateEmbeddedFileByFileName:Success for file: ${fileName}`);
    }
    return response.ok;
  } catch (error) {
    console.error(`_updateEmbeddedFileByFileName:error/${JSON.stringify(params)}: ${JSON.stringify(error)}`);
    return false;
  }
}

const setParams = (msg: string, status: string, fileName: string, filePath: string, googleDriveLink: string = "", googleDrivePath: string = "") => {
  const params = {
    msg,
    status
  }
  if (fileName) {
    params['fileName'] = fileName;
  }
  if (filePath) {
    params['filePath'] = filePath;
  }
  if (googleDriveLink) {
    params['googleDriveLink'] = googleDriveLink;
  }
  if (googleDrivePath) {
    params['googleDrivePath'] = googleDrivePath;
  }
  return params;
}