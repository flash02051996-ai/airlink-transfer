import React, { useEffect, useRef, useState } from 'react';
import {
  Alert,
  AppState,
  FlatList,
  Image,
  Platform,
  SafeAreaView,
  StatusBar as RNStatusBar,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import * as MediaLibrary from 'expo-media-library';
import * as ImageManipulator from 'expo-image-manipulator';
import * as VideoThumbnails from 'expo-video-thumbnails';
import { Audio, InterruptionModeIOS } from 'expo-av';
import * as FileSystem from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import * as Device from 'expo-device';
import {
  downloadFileOverLan,
  probeLanUrls,
  saveReceivedBase64File,
  sendFileOverInternet,
  uploadFileOverLan
} from './src/transferEngine';

const SAVED_PCS_FILE = `${FileSystem.documentDirectory}airlink_saved_pcs.json`;

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function formatMobileDateLabel(ts) {
  if (!ts) return 'Khác';
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  const sameDay = (a, b) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();
  const label = `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
  if (sameDay(d, today)) return `Hôm nay — ${label}`;
  if (sameDay(d, yesterday)) return `Hôm qua — ${label}`;
  return `Ngày ${label}`;
}

export default function App() {
  const [permission, requestPermission] = useCameraPermissions();
  const [scanning, setScanning] = useState(false);

  const [pairingCode, setPairingCode] = useState('');
  const [signalingUrl, setSignalingUrl] = useState('ws://192.168.1.100:4000');
  const [connectionMode, setConnectionMode] = useState(null); // null | 'LAN' | 'INTERNET'
  const [pcName, setPcName] = useState('');
  const [activeLanUrl, setActiveLanUrl] = useState('');
  const [statusMsg, setStatusMsg] = useState('Quét mã QR trên App PC để kết nối — PC sẽ tự duyệt Thư viện Ảnh/Video của máy.');
  const [progress, setProgress] = useState(null);

  const [pcSharedFiles, setPcSharedFiles] = useState([]);
  const [receivedRemoteFiles, setReceivedRemoteFiles] = useState([]);
  const [syncedCatalog, setSyncedCatalog] = useState([]);
  const [libraryTotal, setLibraryTotal] = useState(0);
  const [savedPcs, setSavedPcs] = useState([]);
  const [keepAliveBg, setKeepAliveBg] = useState(true);
  const [mobileTab, setMobileTab] = useState('library'); // 'library' | 'fromPc'
  const [mobileFilter, setMobileFilter] = useState('recent'); // 'recent' | 'date' | 'photo' | 'video'
  const [expandedMobileDates, setExpandedMobileDates] = useState({}); // Mặc định thu gọn tất cả các ngày
  const [selectedLocalIds, setSelectedLocalIds] = useState([]);

  const bgSoundRef = useRef(null);

  const lanWsRef = useRef(null);
  const netWsRef = useRef(null);
  const lastTargetRef = useRef(null); // Lưu PC gần nhất để tự kết nối lại khi mở sáng màn hình!
  const syncedCatalogRef = useRef([]);
  const activeLanUrlRef = useRef('');
  const libraryCursorRef = useRef(null);
  const libraryHasMoreRef = useRef(false);
  const loadingLibraryRef = useRef(false);
  const incomingChunksRef = useRef(new Map());

  const myDeviceName =
    Device.deviceName || (Platform.OS === 'ios' ? 'iPhone (AirLink)' : 'Android (AirLink)');

  useEffect(() => {
    syncedCatalogRef.current = syncedCatalog;
  }, [syncedCatalog]);

  useEffect(() => {
    activeLanUrlRef.current = activeLanUrl;
  }, [activeLanUrl]);

  useEffect(() => {
    // Tải danh sách máy tính đã từng kết nối (lưu lâu dài trên iPhone)
    (async () => {
      try {
        const info = await FileSystem.getInfoAsync(SAVED_PCS_FILE);
        if (info.exists) {
          const raw = await FileSystem.readAsStringAsync(SAVED_PCS_FILE);
          const list = JSON.parse(raw);
          if (Array.isArray(list)) setSavedPcs(list);
        }
      } catch {
        // ignore
      }
    })();

    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active' && lastTargetRef.current) {
        const ws = lanWsRef.current;
        if (!ws || ws.readyState === 2 || ws.readyState === 3) {
          const { url, name, isTunnel } = lastTargetRef.current;
          connectLan(url, name, isTunnel);
        }
      }
    });
    return () => {
      sub.remove();
      lanWsRef.current?.close();
      netWsRef.current?.close();
    };
  }, []);

  const getDeviceTelemetry = async () => {
    let totalStorage = 0;
    let freeStorage = 0;
    try {
      totalStorage = await FileSystem.getTotalDiskCapacityAsync();
      freeStorage = await FileSystem.getFreeDiskStorageAsync();
    } catch {
      // ignore
    }
    return {
      deviceName: myDeviceName,
      model: Device.modelName || (Platform.OS === 'ios' ? 'Apple iPhone' : 'Android'),
      osName: Device.osName || (Platform.OS === 'ios' ? 'iOS' : 'Android'),
      osVersion: Device.osVersion || '',
      totalStorage,
      freeStorage,
      platform: Platform.OS
    };
  };

  /**
   * Pha 2: Tạo thumbnail thông minh:
   * - Ảnh: chạy song song 4 luồng (160px ~4KB) siêu nhanh
   * - Video: chạy tuần tự 1 luồng để không vượt giới hạn bộ giải mã phần cứng HEVC của iOS (đạt 100% thumbnail!)
   */
  const generateThumbsForIds = async (itemIds = [], wsOverride = null) => {
    const ws = wsOverride || lanWsRef.current;
    const targets = syncedCatalogRef.current.filter(
      (item) => itemIds.includes(item.id) && !item.thumbBase64 && item.assetId
    );
    if (!targets.length) return;

    const processOne = async (item) => {
      let thumbBase64 = null;
      let fileSize = item.size || 0;
      try {
        // shouldDownloadFromNetwork: false -> KHÔNG chờ tải video 150MB từ iCloud, trả về trong 2ms!
        const info = await MediaLibrary.getAssetInfoAsync(item.assetId, {
          shouldDownloadFromNetwork: false
        });
        const localUri = info.localUri || item.uri;
        if (localUri && !fileSize) {
          try {
            const fInfo = await FileSystem.getInfoAsync(localUri);
            if (fInfo.exists && fInfo.size) fileSize = fInfo.size;
          } catch {
            // ignore on content:// if unreadable
          }
        }
        if (item.category === 'photo' && localUri) {
          const resized = await ImageManipulator.manipulateAsync(
            localUri,
            [{ resize: { width: 150 } }],
            { compress: 0.4, format: ImageManipulator.SaveFormat.JPEG, base64: true }
          );
          thumbBase64 = resized.base64 || null;
        } else if (item.category === 'video' && localUri && !localUri.startsWith('ph://')) {
          const { uri: thumbUri } = await VideoThumbnails.getThumbnailAsync(localUri, {
            time: 0,
            quality: 0.2
          });
          try {
            const resized = await ImageManipulator.manipulateAsync(
              thumbUri,
              [{ resize: { width: 120 } }],
              { compress: 0.35, format: ImageManipulator.SaveFormat.JPEG, base64: true }
            );
            thumbBase64 = resized.base64 || null;
          } catch {
            thumbBase64 = await FileSystem.readAsStringAsync(thumbUri, {
              encoding: FileSystem.EncodingType.Base64
            });
          } finally {
            FileSystem.deleteAsync(thumbUri, { idempotent: true }).catch(() => {});
          }
        }
      } catch {
        // ignore iCloud-only assets
      }
      return { id: item.id, thumbBase64, size: fileSize };
    };

    const emitBatch = (results) => {
      const valid = results.filter((r) => r.thumbBase64 || r.size);
      if (valid.length > 0) {
        const patchMap = new Map(valid.map((r) => [r.id, r]));
        setSyncedCatalog((prev) =>
          prev.map((x) => {
            const p = patchMap.get(x.id);
            return p
              ? { ...x, thumbBase64: p.thumbBase64 || x.thumbBase64, size: p.size || x.size }
              : x;
          })
        );
        if (ws && ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'thumbs-batch', thumbs: valid }));
        }
      }
    };

    const photoTargets = targets.filter((t) => t.category === 'photo');
    const videoTargets = targets.filter((t) => t.category === 'video');

    // Ảnh: song song 4 luồng
    for (let i = 0; i < photoTargets.length; i += 4) {
      const res = await Promise.all(photoTargets.slice(i, i + 4).map(processOne));
      emitBatch(res);
    }

    // Video: chạy 2 luồng song song (an toàn cho bộ giải mã phần cứng iPhone, nhanh gấp đôi tuần tự!)
    for (let i = 0; i < videoTargets.length; i += 2) {
      const res = await Promise.all(videoTargets.slice(i, i + 2).map(processOne));
      emitBatch(res);
    }
  };

  /**
   * Pha 1 (Siêu tốc < 1 giây): Đọc toàn bộ metadata Thư viện Ảnh & Video (500 mục/lượt)
   * rồi gửi ngay lên PC để hiện đủ 100% các ngày tức thì, sau đó tải thumbnail song song!
   */
  const syncPhoneMediaLibrary = async ({ reset = true, wsOverride = null } = {}) => {
    const ws = wsOverride || lanWsRef.current;
    if (!ws || ws.readyState !== 1 || loadingLibraryRef.current) return;
    if (!reset) return; // Pha 1 đã nạp đủ toàn bộ danh sách metadata rồi!

    loadingLibraryRef.current = true;
    try {
      const perm = await MediaLibrary.requestPermissionsAsync();
      if (!perm.granted) {
        setStatusMsg('Cần cấp quyền Thư viện Ảnh (Tất cả ảnh) để PC tự duyệt ảnh giống 3uTools.');
        loadingLibraryRef.current = false;
        return;
      }

      setStatusMsg('Đang nạp siêu tốc Thư viện Ảnh & Video...');
      const allItems = [];
      let cursor = undefined;
      let hasMore = true;
      let totalCount = 0;
      let batchIndex = 0;

      while (hasMore && allItems.length < 3000) {
        const page = await MediaLibrary.getAssetsAsync({
          first: 200,
          after: cursor,
          mediaType: [MediaLibrary.MediaType.photo, MediaLibrary.MediaType.video],
          sortBy: [[MediaLibrary.SortBy.creationTime, false]]
        });
        totalCount = page.totalCount || totalCount;
        const pageAssets = page.assets || [];
        if (pageAssets.length === 0) break;

        const batchItems = pageAssets.map((asset) => ({
          id: `ml_${asset.id}`,
          assetId: asset.id,
          uri: asset.uri,
          name: asset.filename || `IMG_${asset.id}.${asset.mediaType === 'video' ? 'mp4' : 'jpg'}`,
          category: asset.mediaType === 'video' ? 'video' : 'photo',
          size: 0,
          createdAt: asset.creationTime || 0,
          duration: asset.duration || 0,
          mimeType: asset.mediaType === 'video' ? 'video/mp4' : 'image/jpeg',
          thumbBase64: null
        }));

        allItems.push(...batchItems);
        setLibraryTotal(totalCount || allItems.length);
        setSyncedCatalog([...allItems]);
        syncedCatalogRef.current = [...allItems];

        // Gửi từng gói 200 mục lên PC NGAY LẬP TỨC (hiện ảnh sau 0.3 giây, không đợi hết 3000 mục!)
        if (ws.readyState === 1) {
          ws.send(
            JSON.stringify({
              type: 'device-catalog',
              append: batchIndex > 0,
              hasNextPage: false,
              totalCount: totalCount || allItems.length,
              items: batchItems.map(({ id, name, category, size, createdAt, duration }) => ({
                id,
                name,
                category,
                size,
                createdAt,
                duration,
                thumbBase64: null
              }))
            })
          );
        }
        batchIndex += 1;

        if (!page.endCursor || page.endCursor === cursor) break;
        cursor = page.endCursor;
        hasMore = Boolean(page.hasNextPage);
      }

      libraryHasMoreRef.current = false;
      setStatusMsg(`Đã nạp đủ ${allItems.length} ảnh/video! Đang tải ảnh xem trước mới nhất...`);
      loadingLibraryRef.current = false;

      // Tự động tạo thumbnail song song cho 24 mục mới nhất trước
      const firstIds = allItems.slice(0, 24).map((x) => x.id);
      await generateThumbsForIds(firstIds, ws);
      setStatusMsg(`Sẵn sàng (${allItems.length} ảnh/video) — Bấm bung ngày nào tải ảnh ngày đó tức thì!`);
    } catch (err) {
      setStatusMsg(`Lỗi đọc thư viện: ${err.message}`);
      loadingLibraryRef.current = false;
    }
  };

  const startBackgroundKeepAlive = async () => {
    try {
      if (bgSoundRef.current) return;
      await Audio.setAudioModeAsync({
        allowsRecordingIOS: false,
        staysActiveInBackground: true,
        playsInSilentModeIOS: true,
        interruptionModeIOS: InterruptionModeIOS.MixWithOthers,
        shouldDuckAndroid: false
      });
      const { sound } = await Audio.Sound.createAsync(
        require('./assets/silence.wav'),
        { isLooping: true, volume: 0.0, shouldPlay: true }
      );
      bgSoundRef.current = sound;
    } catch {
      // ignore if audio session unavailable
    }
  };

  const stopBackgroundKeepAlive = async () => {
    try {
      if (bgSoundRef.current) {
        await bgSoundRef.current.stopAsync();
        await bgSoundRef.current.unloadAsync();
        bgSoundRef.current = null;
      }
    } catch {
      bgSoundRef.current = null;
    }
  };

  useEffect(() => {
    if (connectionMode && keepAliveBg) {
      startBackgroundKeepAlive();
    } else {
      stopBackgroundKeepAlive();
    }
  }, [connectionMode, keepAliveBg]);

  useEffect(() => {
    return () => {
      stopBackgroundKeepAlive();
    };
  }, []);

  const disconnectAll = () => {
    lastTargetRef.current = null;
    stopBackgroundKeepAlive();
    lanWsRef.current?.close();
    netWsRef.current?.close();
    lanWsRef.current = null;
    netWsRef.current = null;
    setConnectionMode(null);
    setActiveLanUrl('');
    setPcName('');
    setPcSharedFiles([]);
    setSyncedCatalog([]);
    setStatusMsg('Đã ngắt kết nối khỏi PC.');
  };

  const savePcRecord = async (record) => {
    if (!record || (!record.lanUrls?.length && !record.publicUrl)) return;
    setSavedPcs((prev) => {
      const key = record.name || record.lanUrls?.[0] || record.publicUrl;
      const next = [
        { ...record, id: key, lastUsed: Date.now() },
        ...prev.filter((p) => p.id !== key)
      ].slice(0, 6);
      FileSystem.writeAsStringAsync(SAVED_PCS_FILE, JSON.stringify(next)).catch(() => {});
      return next;
    });
  };

  const removeSavedPc = async (id) => {
    setSavedPcs((prev) => {
      const next = prev.filter((p) => p.id !== id);
      FileSystem.writeAsStringAsync(SAVED_PCS_FILE, JSON.stringify(next)).catch(() => {});
      return next;
    });
  };

  const reconnectSavedPc = async (pc) => {
    setStatusMsg(`Đang kết nối lại với ${pc.name || 'PC'}...`);
    if (pc.lanUrls?.length) {
      const lanMatch = await probeLanUrls(pc.lanUrls);
      if (lanMatch) {
        await connectLan(lanMatch.lanUrl, lanMatch.deviceName, false);
        return;
      }
    }
    if (pc.publicUrl) {
      const pubMatch = await probeLanUrls([pc.publicUrl]);
      if (pubMatch) {
        await connectLan(pubMatch.lanUrl, pubMatch.deviceName, true);
        return;
      }
    }
    Alert.alert(
      'Không tìm thấy máy tính',
      'Hãy chắc chắn App AirLink trên PC đang mở (nếu đổi mạng Wi-Fi hoặc link 3G/4G mới, hãy quét lại mã QR 1 lần).'
    );
    setStatusMsg('Không kết nối được tới PC đã lưu.');
  };

  const connectLan = async (lanUrl, hostName, isInternetTunnel = false) => {
    lastTargetRef.current = { url: lanUrl, name: hostName, isTunnel: isInternetTunnel };
    lanWsRef.current?.close();
    const modeLabel = isInternetTunnel ? '3G/4G/5G (Internet)' : 'LAN (Wi-Fi)';
    setConnectionMode(isInternetTunnel ? 'INTERNET_DIRECT' : 'LAN');
    setActiveLanUrl(lanUrl);
    activeLanUrlRef.current = lanUrl;
    setPcName(hostName || 'AirLink PC');
    setStatusMsg(`Đã kết nối ${modeLabel} tới ${hostName || lanUrl}`);

    const telemetry = await getDeviceTelemetry();
    const wsUrl = lanUrl.replace(/^http/, 'ws') + '/ws';
    const ws = new WebSocket(wsUrl);
    lanWsRef.current = ws;

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'hello', ...telemetry, connectionMode: modeLabel }));
      // Tự động nạp Thư viện Ảnh/Video của iPhone lên PC ngay khi kết nối (giống 3uTools!)
      syncPhoneMediaLibrary({ reset: true, wsOverride: ws });
    };

    ws.onmessage = async (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'shared-files') {
          setPcSharedFiles(msg.files || []);
        } else if (msg.type === 'pc-import-notify' && msg.file) {
          setStatusMsg(`PC vừa gửi tệp mới: ${msg.file.name}`);
        } else if (msg.type === 'request-catalog') {
          await syncPhoneMediaLibrary({ reset: true, wsOverride: ws });
        } else if (msg.type === 'request-more-catalog') {
          await syncPhoneMediaLibrary({ reset: false, wsOverride: ws });
        } else if (msg.type === 'request-thumbs' && Array.isArray(msg.itemIds)) {
          generateThumbsForIds(msg.itemIds, ws);
        } else if (msg.type === 'request-export' && Array.isArray(msg.itemIds)) {
          const targets = syncedCatalogRef.current.filter((item) => msg.itemIds.includes(item.id));
          for (const item of targets) {
            let uploadUri = item.uri;
            // Lấy đường dẫn file gốc chất lượng đầy đủ từ iOS MediaLibrary
            if (item.assetId) {
              try {
                const info = await MediaLibrary.getAssetInfoAsync(item.assetId);
                if (info.localUri) uploadUri = info.localUri;
              } catch {
                // fallback item.uri
              }
            }
            await uploadFileOverLan({
              lanUrl: activeLanUrlRef.current,
              fileUri: uploadUri,
              fileName: item.name,
              mimeType: item.mimeType,
              deviceName: myDeviceName,
              onProgress: (percent) => {
                setProgress({ label: `PC đang lấy: ${item.name}`, percent });
                if (ws.readyState === 1) {
                  ws.send(JSON.stringify({ type: 'export-progress', name: item.name, percent }));
                }
              }
            });
          }
          setProgress(null);
          setStatusMsg(`Đã gửi ${targets.length} file gốc theo yêu cầu từ PC!`);
        }
      } catch {
        // ignore
      }
    };

    ws.onclose = () => {
      setStatusMsg('Kết nối tới PC đã đóng.');
    };
  };

  const sendCatalogToPc = (ws, items, append = true) => {
    if (!ws || ws.readyState !== 1) return;
    ws.send(
      JSON.stringify({
        type: 'device-catalog',
        append,
        items: items.map(({ id, name, category, size, thumbBase64 }) => ({
          id,
          name,
          category,
          size,
          thumbBase64
        }))
      })
    );
  };

  const connectInternetSignaling = (url, code) => {
    netWsRef.current?.close();
    setStatusMsg('Đang kết nối qua Signaling Server...');

    const ws = new WebSocket(url);
    netWsRef.current = ws;

    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          type: 'peer-join',
          code: String(code).trim(),
          deviceName: myDeviceName,
          platform: Platform.OS
        })
      );
    };

    ws.onmessage = async (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === 'join-error') {
        Alert.alert('Không thể ghép nối', msg.message);
        setStatusMsg(msg.message);
        ws.close();
      } else if (msg.type === 'joined-room') {
        const lanMatch = await probeLanUrls(msg.host?.lanUrls || []);
        if (lanMatch) {
          ws.close();
          await connectLan(lanMatch.lanUrl, lanMatch.deviceName, false);
          return;
        }
        setConnectionMode('INTERNET');
        setPcName(msg.host?.name || 'AirLink PC');
        setStatusMsg(`Đã kết nối qua Internet tới ${msg.host?.name || 'PC'}`);
      } else if (msg.type === 'host-disconnected') {
        Alert.alert('PC đã ngắt kết nối', 'Phiên làm việc đã kết thúc.');
        disconnectAll();
      } else if (msg.type === 'relay-message') {
        await handleIncomingRemotePayload(msg.payload);
      }
    };

    ws.onerror = () => {
      setStatusMsg('Không thể kết nối Signaling Server.');
    };
  };

  const handleIncomingRemotePayload = async (payload) => {
    if (!payload) return;
    if (payload.kind === 'file-start') {
      incomingChunksRef.current.set(payload.transferId, {
        name: payload.name,
        size: payload.size,
        totalChunks: payload.totalChunks,
        chunks: new Array(payload.totalChunks),
        received: 0
      });
      setProgress({ label: `Import từ PC: ${payload.name}`, percent: 0 });
    } else if (payload.kind === 'file-chunk') {
      const t = incomingChunksRef.current.get(payload.transferId);
      if (!t) return;
      t.chunks[payload.index] = payload.data;
      t.received += 1;
      const pct = Math.round((t.received / t.totalChunks) * 100);
      setProgress({ label: `Import từ PC: ${t.name}`, percent: pct });
      if (t.received >= t.totalChunks) {
        incomingChunksRef.current.delete(payload.transferId);
        setProgress(null);
        const uri = await saveReceivedBase64File(t.name, t.chunks.join(''));
        setReceivedRemoteFiles((prev) => [
          { id: payload.transferId, name: t.name, size: t.size, uri },
          ...prev
        ]);
        Alert.alert('Đã nhận tệp từ PC', `${t.name} đã sẵn sàng để mở hoặc lưu.`);
      }
    }
  };

  const handleQrScanned = async ({ data }) => {
    setScanning(false);
    try {
      const parsed = JSON.parse(data);
      if (parsed.app === 'airlink') {
        if (parsed.code) setPairingCode(parsed.code);
        if (parsed.signalingUrl) setSignalingUrl(parsed.signalingUrl);

        await savePcRecord({
          name: parsed.deviceName || 'AirLink PC',
          lanUrls: parsed.lanUrls || [],
          publicUrl: parsed.publicUrl || '',
          signalingUrl: parsed.signalingUrl || '',
          code: parsed.code || ''
        });

        setStatusMsg('Đang kiểm tra kết nối Wi-Fi nội bộ (LAN)...');
        const lanMatch = await probeLanUrls(parsed.lanUrls || []);
        if (lanMatch) {
          await connectLan(lanMatch.lanUrl, lanMatch.deviceName, false);
          return;
        }
        if (parsed.publicUrl) {
          setStatusMsg('Đang kết nối qua 3G/4G/5G (Internet Tunnel)...');
          const pubMatch = await probeLanUrls([parsed.publicUrl]);
          if (pubMatch) {
            await connectLan(pubMatch.lanUrl, pubMatch.deviceName, true);
            return;
          }
        }
        if (parsed.signalingUrl && parsed.code) {
          connectInternetSignaling(parsed.signalingUrl, parsed.code);
          return;
        }
      }
    } catch {
      if (data.startsWith('http://') || data.startsWith('https://')) {
        // Hỗ trợ 1 mã QR thông minh duy nhất: https://xxx.trycloudflare.com/?lan=http://192.168.x.x:4545&code=...&name=...
        const [rawBase, rawQuery = ''] = data.split('?');
        const baseClean = rawBase.replace(/\/$/, '');
        const getParam = (key) => {
          const m = rawQuery.match(new RegExp(`(?:^|&)${key}=([^&]*)`));
          return m ? decodeURIComponent(m[1].replace(/\+/g, ' ')) : '';
        };
        const lanParam = getParam('lan').replace(/\/$/, '');
        const nameParam = getParam('name') || 'AirLink PC';
        const codeParam = getParam('code');
        const isBaseTunnel = baseClean.startsWith('https://') || baseClean.includes('trycloudflare.com');

        if (codeParam) setPairingCode(codeParam);

        const lanUrlsToTry = lanParam ? [lanParam] : (!isBaseTunnel ? [baseClean] : []);
        const publicUrlToTry = isBaseTunnel ? baseClean : '';

        await savePcRecord({
          name: nameParam,
          lanUrls: lanUrlsToTry,
          publicUrl: publicUrlToTry,
          code: codeParam
        });

        // Ưu tiên thử Wi-Fi LAN trước cho tốc độ tối đa, nếu đang bật 3G/4G/5G tự chuyển sang Public URL!
        if (lanUrlsToTry.length) {
          setStatusMsg('Đang kiểm tra kết nối Wi-Fi nội bộ (LAN)...');
          const lanMatch = await probeLanUrls(lanUrlsToTry);
          if (lanMatch) {
            await connectLan(lanMatch.lanUrl, lanMatch.deviceName || nameParam, false);
            return;
          }
        }
        if (publicUrlToTry) {
          setStatusMsg('Đang kết nối qua 3G/4G/5G (Internet Tunnel)...');
          const pubMatch = await probeLanUrls([publicUrlToTry]);
          if (pubMatch) {
            await connectLan(pubMatch.lanUrl, pubMatch.deviceName || nameParam, true);
            return;
          }
        }
      }
    }
    Alert.alert('Mã QR không hợp lệ', 'Hãy quét mã QR hiển thị trên App AirLink PC.');
  };

  const openScanner = async () => {
    if (!permission?.granted) {
      const res = await requestPermission();
      if (!res.granted) {
        Alert.alert('Thiếu quyền Camera', 'Vui lòng cấp quyền Camera để quét mã QR.');
        return;
      }
    }
    setScanning(true);
  };

  const syncDocumentsToPcBrowser = async () => {
    const res = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
    if (res.canceled || !res.assets?.length) return;

    const newItems = res.assets.map((asset, idx) => ({
      id: `doc_${Date.now()}_${idx}`,
      uri: asset.uri,
      name: asset.name,
      category: 'file',
      size: asset.size || 0,
      mimeType: asset.mimeType || 'application/octet-stream',
      thumbBase64: null
    }));

    const merged = [...newItems, ...syncedCatalog];
    setSyncedCatalog(merged);
    if (lanWsRef.current?.readyState === 1) {
      sendCatalogToPc(lanWsRef.current, newItems, true);
      setStatusMsg(`Đã thêm ${newItems.length} tài liệu lên tab Files của PC!`);
    }
  };

  const sendSingleFile = async ({ uri, name, mimeType }) => {
    try {
      setProgress({ label: `Đang gửi ${name}`, percent: 0 });
      if (connectionMode === 'LAN' || connectionMode === 'INTERNET_DIRECT') {
        await uploadFileOverLan({
          lanUrl: activeLanUrl,
          fileUri: uri,
          fileName: name,
          mimeType,
          deviceName: myDeviceName,
          onProgress: (percent) => setProgress({ label: `Gửi → PC: ${name}`, percent })
        });
      } else if (connectionMode === 'INTERNET') {
        await sendFileOverInternet({
          ws: netWsRef.current,
          fileUri: uri,
          fileName: name,
          onProgress: (percent) => setProgress({ label: `Internet • ${name}`, percent })
        });
      }
      setProgress(null);
      setStatusMsg(`Đã xuất thành công sang PC: ${name}`);
    } catch (err) {
      setProgress(null);
      Alert.alert('Lỗi gửi file', err.message);
    }
  };

  const toggleSelectLocalItem = (id) => {
    setSelectedLocalIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const sendSelectedLibraryItems = async () => {
    if (!selectedLocalIds.length) return;
    const targets = syncedCatalog.filter((item) => selectedLocalIds.includes(item.id));
    setSelectedLocalIds([]);
    for (const item of targets) {
      let uploadUri = item.uri;
      if (item.assetId) {
        try {
          const info = await MediaLibrary.getAssetInfoAsync(item.assetId);
          if (info.localUri) uploadUri = info.localUri;
        } catch {
          // fallback item.uri
        }
      }
      await sendSingleFile({ uri: uploadUri, name: item.name, mimeType: item.mimeType });
    }
  };

  const pickMediaAndSend = async () => {
    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images', 'videos'],
      allowsMultipleSelection: true,
      quality: 1,
      videoExportPreset: ImagePicker.VideoExportPreset.Passthrough,
      preferredAssetRepresentationMode:
        ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Current
    });
    if (res.canceled || !res.assets?.length) return;
    for (const asset of res.assets) {
      const name = asset.fileName || `media_${Date.now()}.${asset.type === 'video' ? 'mp4' : 'jpg'}`;
      await sendSingleFile({ uri: asset.uri, name, mimeType: asset.mimeType });
    }
  };

  const pickDocumentAndSend = async () => {
    const res = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
    if (res.canceled || !res.assets?.length) return;
    for (const asset of res.assets) {
      await sendSingleFile({ uri: asset.uri, name: asset.name, mimeType: asset.mimeType });
    }
  };

  const handleDownloadFromPc = async (file) => {
    try {
      setProgress({ label: `Đang tải ${file.name}`, percent: 0 });
      const localUri = await downloadFileOverLan({
        lanUrl: activeLanUrl,
        fileId: file.id,
        fileName: file.name,
        onProgress: (percent) => setProgress({ label: `Đang tải ${file.name}`, percent })
      });
      setProgress(null);

      // Nếu là ảnh/video thì tự lưu thẳng vào Thư viện Ảnh iPhone giống 3uTools!
      if (file.category === 'photo' || file.category === 'video') {
        const perm = await MediaLibrary.requestPermissionsAsync();
        if (perm.granted) {
          await MediaLibrary.saveToLibraryAsync(localUri);
          Alert.alert('Đã lưu vào Thư viện Ảnh', `${file.name} đã được lưu thẳng vào Ảnh trên iPhone!`);
          return;
        }
      }

      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(localUri);
      } else {
        Alert.alert('Đã tải xong', `File đã lưu tại: ${localUri}`);
      }
    } catch (err) {
      setProgress(null);
      Alert.alert('Lỗi tải file', err.message);
    }
  };

  const filteredMobileCatalog = syncedCatalog.filter((item) => {
    if (mobileFilter === 'photo') return item.category === 'photo';
    if (mobileFilter === 'video') return item.category === 'video';
    return true;
  });

  const mobileDateGroups = (() => {
    const map = new Map();
    for (const item of filteredMobileCatalog) {
      const key = formatMobileDateLabel(item.createdAt);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(item);
    }
    return Array.from(map.entries()).map(([label, items]) => ({ label, items }));
  })();

  const toggleSelectWholeDay = (items) => {
    const ids = items.map((i) => i.id);
    setSelectedLocalIds((prev) => {
      const allSelected = ids.every((id) => prev.includes(id));
      if (allSelected) return prev.filter((id) => !ids.includes(id));
      return Array.from(new Set([...prev, ...ids]));
    });
  };

  if (scanning) {
    return (
      <View style={styles.scannerContainer}>
        <CameraView
          style={StyleSheet.absoluteFillObject}
          barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
          onBarcodeScanned={handleQrScanned}
        />
        <TouchableOpacity style={styles.cancelScanBtn} onPress={() => setScanning(false)}>
          <Text style={styles.btnText}>Đóng Camera</Text>
        </TouchableOpacity>
      </View>
    );
  }

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar style="light" />
      <View style={styles.topHeader}>
        <View>
          <Text style={styles.title}>AirLink</Text>
          <Text style={styles.subtitle}>Quản lý & truyền file iOS không dây</Text>
        </View>
        <View style={[styles.badge, connectionMode ? styles.badgeOnline : styles.badgeIdle]}>
          <Text style={styles.badgeText}>
            {connectionMode === 'LAN'
              ? 'Wi-Fi LAN'
              : connectionMode === 'INTERNET_DIRECT' || connectionMode === 'INTERNET'
              ? '3G/4G/5G'
              : 'Chưa kết nối'}
          </Text>
        </View>
      </View>

      <View style={styles.body}>
        <Text style={styles.status}>{statusMsg}</Text>

        {!connectionMode ? (
          <View style={{ flex: 1 }}>
            {savedPcs.length > 0 && (
              <View style={styles.card}>
                <Text style={styles.cardTitle}>Máy tính đã từng kết nối (1 chạm)</Text>
                {savedPcs.map((pc) => (
                  <View key={pc.id} style={styles.fileItem}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.fileName} numberOfLines={1}>{pc.name}</Text>
                      <Text style={styles.muted} numberOfLines={1}>
                        {pc.lanUrls?.[0] || pc.publicUrl}
                      </Text>
                    </View>
                    <TouchableOpacity
                      style={[styles.downloadBtn, { backgroundColor: '#16a34a' }]}
                      onPress={() => reconnectSavedPc(pc)}
                    >
                      <Text style={styles.downloadBtnText}>Kết nối</Text>
                    </TouchableOpacity>
                    <TouchableOpacity onPress={() => removeSavedPc(pc.id)} style={{ paddingHorizontal: 4 }}>
                      <Text style={{ color: '#dc2626', fontWeight: '700', fontSize: 12 }}>Xóa</Text>
                    </TouchableOpacity>
                  </View>
                ))}
              </View>
            )}

            <View style={styles.card}>
              <TouchableOpacity style={styles.primaryBtn} onPress={openScanner}>
                <Text style={styles.btnText}>Quét mã QR trên App PC</Text>
              </TouchableOpacity>

              <Text style={styles.divider}>— Hoặc nhập mã ghép nối 6 số —</Text>

              <TextInput
                style={styles.input}
                placeholder="Mã 6 chữ số (vd: 482910)"
                placeholderTextColor="#94a3b8"
                keyboardType="number-pad"
                maxLength={6}
                value={pairingCode}
                onChangeText={setPairingCode}
              />
              <TextInput
                style={styles.input}
                placeholder="Signaling URL (vd: ws://192.168.1.5:4000)"
                placeholderTextColor="#94a3b8"
                autoCapitalize="none"
                value={signalingUrl}
                onChangeText={setSignalingUrl}
              />
              <TouchableOpacity
                style={styles.secondaryBtn}
                onPress={() => connectInternetSignaling(signalingUrl, pairingCode)}
              >
                <Text style={styles.secondaryBtnText}>Liên kết với PC</Text>
              </TouchableOpacity>
            </View>
          </View>
        ) : (
          <View style={{ flex: 1 }}>
            <View style={styles.card}>
              <View style={styles.rowBetween}>
                <Text style={styles.cardTitle}>PC: {pcName}</Text>
                <TouchableOpacity onPress={disconnectAll}>
                  <Text style={{ color: '#dc2626', fontWeight: '700' }}>Ngắt kết nối</Text>
                </TouchableOpacity>
              </View>

              <TouchableOpacity
                style={[
                  styles.secondaryBtn,
                  {
                    marginBottom: 10,
                    paddingVertical: 9,
                    backgroundColor: keepAliveBg ? '#ecfdf5' : '#f8fafc',
                    borderColor: keepAliveBg ? '#16a34a' : '#cbd5e1'
                  }
                ]}
                onPress={() => setKeepAliveBg((v) => !v)}
              >
                <Text style={{ color: keepAliveBg ? '#15803d' : '#475569', fontWeight: '700', fontSize: 12.5 }}>
                  Chạy nền khi tắt màn hình: {keepAliveBg ? 'ĐANG BẬT (Giữ kết nối)' : 'ĐANG TẮT'}
                </Text>
              </TouchableOpacity>

              <View style={styles.actionRow}>
                <TouchableOpacity
                  style={[
                    mobileTab === 'library' ? styles.primaryBtn : styles.secondaryBtn,
                    { flex: 1, paddingVertical: 10 }
                  ]}
                  onPress={() => setMobileTab('library')}
                >
                  <Text style={mobileTab === 'library' ? styles.btnText : styles.secondaryBtnText}>
                    Thư viện ({syncedCatalog.length}/{libraryTotal || syncedCatalog.length})
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[
                    mobileTab === 'fromPc' ? styles.primaryBtn : styles.secondaryBtn,
                    { flex: 1, paddingVertical: 10 }
                  ]}
                  onPress={() => setMobileTab('fromPc')}
                >
                  <Text style={mobileTab === 'fromPc' ? styles.btnText : styles.secondaryBtnText}>
                    Từ PC ({(connectionMode === 'INTERNET' ? receivedRemoteFiles : pcSharedFiles).length})
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.secondaryBtn, { paddingHorizontal: 12, paddingVertical: 10 }]}
                  onPress={pickDocumentAndSend}
                >
                  <Text style={styles.secondaryBtnText}>+ Tệp</Text>
                </TouchableOpacity>
              </View>

              {progress && (
                <View style={{ marginTop: 10 }}>
                  <Text style={styles.muted}>
                    {progress.label} ({progress.percent}%)
                  </Text>
                  <View style={styles.progressTrack}>
                    <View style={[styles.progressFill, { width: `${progress.percent}%` }]} />
                  </View>
                </View>
              )}
            </View>

            {mobileTab === 'library' ? (
              <View style={[styles.card, { flex: 1, padding: 10 }]}>
                <View style={styles.rowBetween}>
                  <Text style={[styles.cardTitle, { marginBottom: 0 }]}>
                    Chạm ảnh/video để gửi nhanh
                  </Text>
                  {selectedLocalIds.length > 0 ? (
                    <TouchableOpacity
                      style={[styles.downloadBtn, { backgroundColor: '#16a34a' }]}
                      onPress={sendSelectedLibraryItems}
                    >
                      <Text style={styles.downloadBtnText}>
                        Gửi ngay ({selectedLocalIds.length})
                      </Text>
                    </TouchableOpacity>
                  ) : (
                    <TouchableOpacity onPress={() => syncPhoneMediaLibrary({ reset: false })}>
                      <Text style={{ color: '#0078d7', fontWeight: '700', fontSize: 12.5 }}>
                        + Tải thêm
                      </Text>
                    </TouchableOpacity>
                  )}
                </View>

                <View style={styles.filterRow}>
                  {[
                    { id: 'recent', label: 'Gần nhất' },
                    { id: 'date', label: 'Theo ngày' },
                    { id: 'photo', label: 'Ảnh' },
                    { id: 'video', label: 'Video' }
                  ].map((f) => (
                    <TouchableOpacity
                      key={f.id}
                      style={[styles.filterPill, mobileFilter === f.id && styles.filterPillActive]}
                      onPress={() => setMobileFilter(f.id)}
                    >
                      <Text
                        style={[
                          styles.filterPillText,
                          mobileFilter === f.id && styles.filterPillTextActive
                        ]}
                      >
                        {f.label}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>

                {mobileFilter === 'date' ? (
                  <FlatList
                    key="library-by-date"
                    data={mobileDateGroups}
                    keyExtractor={(g) => g.label}
                    onEndReached={() => syncPhoneMediaLibrary({ reset: false })}
                    onEndReachedThreshold={0.4}
                    contentContainerStyle={{ paddingTop: 6 }}
                    ListEmptyComponent={
                      <Text style={styles.muted}>Đang nạp Thư viện Ảnh & Video của iPhone...</Text>
                    }
                    renderItem={({ item: group }) => {
                      const allDayChecked =
                        group.items.length > 0 &&
                        group.items.every((x) => selectedLocalIds.includes(x.id));
                      const isExpanded = Boolean(expandedMobileDates[group.label]);
                      const toggleExpandDay = () => {
                        const willExpand = !isExpanded;
                        setExpandedMobileDates((prev) => ({
                          ...prev,
                          [group.label]: willExpand
                        }));
                        if (willExpand) {
                          const needThumbs = group.items
                            .filter((x) => !x.thumbBase64)
                            .map((x) => x.id);
                          if (needThumbs.length) generateThumbsForIds(needThumbs);
                        }
                      };
                      return (
                        <View style={{ marginBottom: 10 }}>
                          <TouchableOpacity
                            style={styles.dateGroupHeader}
                            activeOpacity={0.75}
                            onPress={toggleExpandDay}
                          >
                            <Text style={styles.dateGroupTitle}>
                              {isExpanded ? '▼' : '▶'} {group.label} ({group.items.length})
                            </Text>
                            <TouchableOpacity
                              style={[
                                styles.dateCheckBtn,
                                allDayChecked && { backgroundColor: '#16a34a', borderColor: '#16a34a' }
                              ]}
                              onPress={() => toggleSelectWholeDay(group.items)}
                            >
                              <Text
                                style={[
                                  styles.dateCheckText,
                                  allDayChecked && { color: '#ffffff' }
                                ]}
                              >
                                {allDayChecked ? '✓ Đã chọn' : '☐ Chọn ngày'}
                              </Text>
                            </TouchableOpacity>
                          </TouchableOpacity>
                          {isExpanded && (
                            <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
                              {group.items.map((item) => {
                                const selected = selectedLocalIds.includes(item.id);
                                const imgSource = item.thumbBase64
                                  ? { uri: `data:image/jpeg;base64,${item.thumbBase64}` }
                                  : item.uri
                                  ? { uri: item.uri }
                                  : null;
                                return (
                                  <TouchableOpacity
                                    key={item.id}
                                    style={[styles.gridCell, selected && styles.gridCellSelected]}
                                    onPress={() => toggleSelectLocalItem(item.id)}
                                  >
                                    {imgSource ? (
                                      <Image source={imgSource} style={styles.gridImg} />
                                    ) : (
                                      <View style={styles.gridPlaceholder}>
                                        <Text style={{ fontSize: 22 }}>{item.category === 'video' ? '🎬' : '🖼️'}</Text>
                                      </View>
                                    )}
                                    {item.category === 'video' && (
                                      <View style={styles.gridVideoTag}>
                                        <Text style={styles.gridVideoText}>🎬</Text>
                                      </View>
                                    )}
                                    {selected && (
                                      <View style={styles.gridCheck}>
                                        <Text style={{ color: '#fff', fontWeight: '800', fontSize: 12 }}>✓</Text>
                                      </View>
                                    )}
                                  </TouchableOpacity>
                                );
                              })}
                            </View>
                          )}
                        </View>
                      );
                    }}
                  />
                ) : (
                  <FlatList
                    key="library-grid-3"
                    data={filteredMobileCatalog}
                    numColumns={3}
                    keyExtractor={(item) => item.id}
                    onEndReached={() => syncPhoneMediaLibrary({ reset: false })}
                    onEndReachedThreshold={0.4}
                    contentContainerStyle={{ paddingTop: 8 }}
                    ListEmptyComponent={
                      <Text style={styles.muted}>Đang nạp Thư viện Ảnh & Video của iPhone...</Text>
                    }
                    renderItem={({ item }) => {
                      const selected = selectedLocalIds.includes(item.id);
                      const imgSource = item.thumbBase64
                        ? { uri: `data:image/jpeg;base64,${item.thumbBase64}` }
                        : item.uri
                        ? { uri: item.uri }
                        : null;
                      return (
                        <TouchableOpacity
                          style={[styles.gridCell, selected && styles.gridCellSelected]}
                          onPress={() => toggleSelectLocalItem(item.id)}
                        >
                          {imgSource ? (
                            <Image source={imgSource} style={styles.gridImg} />
                          ) : (
                            <View style={styles.gridPlaceholder}>
                              <Text style={{ fontSize: 22 }}>{item.category === 'video' ? '🎬' : '🖼️'}</Text>
                            </View>
                          )}
                          {item.category === 'video' && (
                            <View style={styles.gridVideoTag}>
                              <Text style={styles.gridVideoText}>🎬</Text>
                            </View>
                          )}
                          {selected && (
                            <View style={styles.gridCheck}>
                              <Text style={{ color: '#fff', fontWeight: '800', fontSize: 12 }}>✓</Text>
                            </View>
                          )}
                        </TouchableOpacity>
                      );
                    }}
                  />
                )}
              </View>
            ) : (
              <View style={[styles.card, { flex: 1 }]}>
                <Text style={styles.cardTitle}>
                  Tệp PC nhập vào ĐT (Import)
                </Text>
                <FlatList
                  key="from-pc-list"
                  data={connectionMode === 'INTERNET' ? receivedRemoteFiles : pcSharedFiles}
                  keyExtractor={(item) => item.id}
                  ListEmptyComponent={
                    <Text style={styles.muted}>Chưa có tệp nào được PC gửi sang.</Text>
                  }
                  renderItem={({ item }) => (
                    <View style={styles.fileItem}>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.fileName} numberOfLines={1}>
                          {item.name}
                        </Text>
                        <Text style={styles.muted}>{formatBytes(item.size)}</Text>
                      </View>
                      <TouchableOpacity
                        style={styles.downloadBtn}
                        onPress={() =>
                          connectionMode === 'INTERNET'
                            ? Sharing.shareAsync(item.uri)
                            : handleDownloadFromPc(item)
                        }
                      >
                        <Text style={styles.downloadBtnText}>Tải & Lưu</Text>
                      </TouchableOpacity>
                    </View>
                  )}
                />
              </View>
            )}
          </View>
        )}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f1f5f9' },
  topHeader: {
    backgroundColor: '#0078d7',
    paddingHorizontal: 18,
    paddingTop: Platform.OS === 'android' ? (RNStatusBar.currentHeight || 28) + 12 : 16,
    paddingBottom: 16,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center'
  },
  title: { fontSize: 22, fontWeight: '800', color: '#ffffff' },
  subtitle: { fontSize: 12, color: 'rgba(255,255,255,0.85)', marginTop: 2 },
  badge: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999 },
  badgeOnline: { backgroundColor: '#16a34a' },
  badgeIdle: { backgroundColor: 'rgba(255,255,255,0.22)' },
  badgeText: { color: '#ffffff', fontSize: 12, fontWeight: '700' },
  body: { flex: 1, padding: 16 },
  status: { color: '#475569', fontSize: 13, marginBottom: 12 },
  card: {
    backgroundColor: '#ffffff',
    borderRadius: 14,
    padding: 16,
    marginBottom: 14,
    borderWidth: 1,
    borderColor: '#e2e8f0'
  },
  cardTitle: { color: '#0f172a', fontSize: 15, fontWeight: '700', marginBottom: 10 },
  primaryBtn: {
    backgroundColor: '#0078d7',
    paddingVertical: 13,
    borderRadius: 10,
    alignItems: 'center'
  },
  syncBtn: {
    backgroundColor: '#16a34a',
    paddingVertical: 12,
    borderRadius: 10,
    alignItems: 'center'
  },
  secondaryBtn: {
    backgroundColor: '#f8fafc',
    paddingVertical: 13,
    borderRadius: 10,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#cbd5e1'
  },
  btnText: { color: '#ffffff', fontWeight: '700', fontSize: 13.5 },
  secondaryBtnText: { color: '#0f172a', fontWeight: '700', fontSize: 13.5 },
  divider: { color: '#94a3b8', textAlign: 'center', marginVertical: 14, fontSize: 12 },
  input: {
    backgroundColor: '#f8fafc',
    borderWidth: 1,
    borderColor: '#cbd5e1',
    borderRadius: 10,
    color: '#0f172a',
    padding: 12,
    marginBottom: 10,
    fontSize: 14
  },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 },
  actionRow: { flexDirection: 'row', gap: 10 },
  muted: { color: '#64748b', fontSize: 12.5 },
  progressTrack: { height: 6, backgroundColor: '#e2e8f0', borderRadius: 99, marginTop: 6, overflow: 'hidden' },
  progressFill: { height: 100 + '%', backgroundColor: '#16a34a' },
  fileItem: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#f1f5f9',
    gap: 10
  },
  fileName: { color: '#0f172a', fontWeight: '600', fontSize: 14 },
  downloadBtn: { backgroundColor: '#0078d7', paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8 },
  downloadBtnText: { color: '#ffffff', fontWeight: '700', fontSize: 12.5 },
  scannerContainer: { flex: 1, backgroundColor: '#000', justifyContent: 'flex-end', padding: 24 },
  cancelScanBtn: { backgroundColor: '#dc2626', padding: 14, borderRadius: 12, alignItems: 'center', marginBottom: 20 },
  gridCell: {
    width: '31.5%',
    aspectRatio: 1,
    margin: '0.9%',
    borderRadius: 8,
    overflow: 'hidden',
    backgroundColor: '#e2e8f0',
    borderWidth: 2,
    borderColor: 'transparent',
    position: 'relative'
  },
  gridCellSelected: { borderColor: '#16a34a' },
  gridImg: { width: '100%', height: '100%' },
  gridPlaceholder: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  gridVideoTag: {
    position: 'absolute',
    bottom: 4,
    right: 4,
    backgroundColor: 'rgba(15,23,42,0.72)',
    borderRadius: 4,
    paddingHorizontal: 4,
    paddingVertical: 1
  },
  gridVideoText: { color: '#fff', fontSize: 10 },
  gridCheck: {
    position: 'absolute',
    top: 4,
    left: 4,
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: '#16a34a',
    alignItems: 'center',
    justifyContent: 'center'
  },
  filterRow: { flexDirection: 'row', gap: 6, marginTop: 8, marginBottom: 4 },
  filterPill: {
    flex: 1,
    paddingVertical: 6,
    borderRadius: 999,
    backgroundColor: '#f1f5f9',
    borderWidth: 1,
    borderColor: '#cbd5e1',
    alignItems: 'center'
  },
  filterPillActive: { backgroundColor: '#0078d7', borderColor: '#0078d7' },
  filterPillText: { color: '#334155', fontSize: 12, fontWeight: '600' },
  filterPillTextActive: { color: '#ffffff' },
  dateGroupHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#f1f5f9',
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 8,
    marginBottom: 6,
    borderLeftWidth: 3,
    borderLeftColor: '#0078d7'
  },
  dateGroupTitle: { color: '#0f172a', fontWeight: '700', fontSize: 12.5 },
  dateCheckBtn: {
    borderWidth: 1,
    borderColor: '#0078d7',
    backgroundColor: '#ffffff',
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 6
  },
  dateCheckText: { color: '#0078d7', fontWeight: '700', fontSize: 11.5 }
});
