import * as FileSystem from 'expo-file-system';

const CHUNK_SIZE = 48 * 1024; // 48KB mỗi gói base64

/**
 * Thử ping lần lượt các địa chỉ LAN của PC trong thời gian ngắn (1.2 giây)
 * Nếu phản hồi -> ưu tiên dùng LAN tốc độ cao.
 */
export async function probeLanUrls(lanUrls = []) {
  for (const url of lanUrls) {
    if (!url) continue;
    const cleanUrl = url.replace(/\/$/, '');
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2200);
      const res = await fetch(`${cleanUrl}/api/ping`, { signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        if (data?.ok) {
          return { lanUrl: cleanUrl, deviceName: data.deviceName || 'AirLink PC' };
        }
      }
    } catch {
      // Thử IP tiếp theo
    }
  }
  return null;
}

/**
 * Upload file qua LAN bằng expo-file-system (nhanh, hỗ trợ file lớn trên iOS/Android)
 */
export async function uploadFileOverLan({ lanUrl, fileUri, fileName, mimeType, deviceName, onProgress }) {
  const uploadTask = FileSystem.createUploadTask(
    `${lanUrl}/api/upload`,
    fileUri,
    {
      httpMethod: 'POST',
      uploadType: FileSystem.FileSystemUploadType.MULTIPART,
      sessionType: FileSystem.FileSystemSessionType.BACKGROUND,
      fieldName: 'files',
      mimeType: mimeType || 'application/octet-stream',
      headers: {
        'x-device-name': encodeURIComponent(deviceName || 'iPhone')
      }
    },
    (data) => {
      if (data.totalBytesExpectedToSend > 0) {
        const pct = Math.round((data.totalBytesSent / data.totalBytesExpectedToSend) * 100);
        onProgress?.(pct);
      }
    }
  );

  const result = await uploadTask.uploadAsync();
  if (!result || result.status !== 200) {
    throw new Error(`Upload LAN thất bại (HTTP ${result?.status || 'ERR'})`);
  }
  return JSON.parse(result.body);
}

/**
 * Tải file từ PC qua LAN về thư mục cache của điện thoại
 */
export async function downloadFileOverLan({ lanUrl, fileId, fileName, onProgress }) {
  const safeName = (fileName || 'download').replace(/[<>:"/\\|?*]/g, '_');
  const targetUri = `${FileSystem.cacheDirectory}${Date.now()}_${safeName}`;
  const downloadResumable = FileSystem.createDownloadResumable(
    `${lanUrl}/api/download/${fileId}`,
    targetUri,
    {
      sessionType: FileSystem.FileSystemSessionType.BACKGROUND
    },
    (progress) => {
      if (progress.totalBytesExpectedToWrite > 0) {
        const pct = Math.round(
          (progress.totalBytesWritten / progress.totalBytesExpectedToWrite) * 100
        );
        onProgress?.(pct);
      }
    }
  );

  const res = await downloadResumable.downloadAsync();
  if (!res || res.status !== 200) {
    throw new Error('Không thể tải file từ PC.');
  }
  return res.uri;
}

/**
 * Gửi file qua Internet (Signaling Relay / P2P) bằng cơ chế chia nhỏ chunk
 */
export async function sendFileOverInternet({ ws, fileUri, fileName, onProgress }) {
  if (!ws || ws.readyState !== 1) {
    throw new Error('Chưa kết nối tới Signaling Server.');
  }
  const base64 = await FileSystem.readAsStringAsync(fileUri, {
    encoding: FileSystem.EncodingType.Base64
  });

  const transferId = `mob_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const totalChunks = Math.max(1, Math.ceil(base64.length / CHUNK_SIZE));

  ws.send(
    JSON.stringify({
      type: 'relay-message',
      payload: {
        kind: 'file-start',
        transferId,
        name: fileName,
        size: Math.floor((base64.length * 3) / 4),
        totalChunks
      }
    })
  );

  for (let i = 0; i < totalChunks; i += 1) {
    const slice = base64.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
    ws.send(
      JSON.stringify({
        type: 'relay-message',
        payload: {
          kind: 'file-chunk',
          transferId,
          index: i,
          data: slice
        }
      })
    );
    onProgress?.(Math.round(((i + 1) / totalChunks) * 100));
    if (i % 8 === 0) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }
}

/**
 * Lưu file base64 nhận được qua Internet vào bộ nhớ đệm để mở/lưu trên iOS/Android
 */
export async function saveReceivedBase64File(fileName, base64) {
  const safeName = (fileName || 'received_file').replace(/[<>:"/\\|?*]/g, '_');
  const uri = `${FileSystem.cacheDirectory}${Date.now()}_${safeName}`;
  await FileSystem.writeAsStringAsync(uri, base64, {
    encoding: FileSystem.EncodingType.Base64
  });
  return uri;
}
