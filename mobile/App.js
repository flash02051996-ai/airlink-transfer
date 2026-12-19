import React, { useEffect, useRef, useState } from 'react';
import {
  Alert,
  FlatList,
  Platform,
  SafeAreaView,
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

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

export default function App() {
  const [permission, requestPermission] = useCameraPermissions();
  const [scanning, setScanning] = useState(false);

  const [pairingCode, setPairingCode] = useState('');
  const [signalingUrl, setSignalingUrl] = useState('ws://192.168.1.100:4000');
  const [connectionMode, setConnectionMode] = useState(null); // null | 'LAN' | 'INTERNET'
  const [pcName, setPcName] = useState('');
  const [activeLanUrl, setActiveLanUrl] = useState('');
  const [statusMsg, setStatusMsg] = useState('Quét mã QR trên App PC để quản lý và truyền file không dây.');
  const [progress, setProgress] = useState(null);

  const [pcSharedFiles, setPcSharedFiles] = useState([]);
  const [receivedRemoteFiles, setReceivedRemoteFiles] = useState([]);
  // Lưu danh mục ảnh/video đã đồng bộ lên giao diện 3uTools PC để PC chọn Export từ xa
  const [syncedCatalog, setSyncedCatalog] = useState([]);

  const lanWsRef = useRef(null);
  const netWsRef = useRef(null);
  const syncedCatalogRef = useRef([]);
  const activeLanUrlRef = useRef('');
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
    return () => {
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
      // ignore on unsupported platforms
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

  const disconnectAll = () => {
    lanWsRef.current?.close();
    netWsRef.current?.close();
    lanWsRef.current = null;
    netWsRef.current = null;
    setConnectionMode(null);
    setActiveLanUrl('');
    setPcName('');
    setPcSharedFiles([]);
    setStatusMsg('Đã ngắt kết nối khỏi PC.');
  };

  const connectLan = async (lanUrl, hostName) => {
    lanWsRef.current?.close();
    setConnectionMode('LAN');
    setActiveLanUrl(lanUrl);
    activeLanUrlRef.current = lanUrl;
    setPcName(hostName || 'AirLink PC');
    setStatusMsg(`Đã kết nối Wi-Fi nội bộ (LAN) tới ${hostName || lanUrl}`);

    const telemetry = await getDeviceTelemetry();
    const wsUrl = lanUrl.replace(/^http/, 'ws') + '/ws';
    const ws = new WebSocket(wsUrl);
    lanWsRef.current = ws;

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'hello', ...telemetry }));
      if (syncedCatalogRef.current.length > 0) {
        sendCatalogToPc(ws, syncedCatalogRef.current);
      }
    };

    ws.onmessage = async (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'shared-files') {
          setPcSharedFiles(msg.files || []);
        } else if (msg.type === 'pc-import-notify' && msg.file) {
          setStatusMsg(`PC vừa Import tệp mới: ${msg.file.name}`);
        } else if (msg.type === 'request-catalog') {
          sendCatalogToPc(ws, syncedCatalogRef.current);
        } else if (msg.type === 'request-export' && Array.isArray(msg.itemIds)) {
          // PC chọn nhiều ảnh/video trên giao diện 3uTools và bấm "Export về PC"
          const targets = syncedCatalogRef.current.filter((item) => msg.itemIds.includes(item.id));
          for (const item of targets) {
            await uploadFileOverLan({
              lanUrl: activeLanUrlRef.current,
              fileUri: item.uri,
              fileName: item.name,
              mimeType: item.mimeType,
              deviceName: myDeviceName,
              onProgress: (percent) => setProgress({ label: `Export → PC: ${item.name}`, percent })
            });
          }
          setProgress(null);
          setStatusMsg(`Đã Export ${targets.length} mục theo yêu cầu từ PC!`);
        }
      } catch {
        // ignore
      }
    };

    ws.onclose = () => {
      setStatusMsg('Kết nối LAN đã đóng.');
    };
  };

  const sendCatalogToPc = (ws, items) => {
    if (!ws || ws.readyState !== 1) return;
    ws.send(
      JSON.stringify({
        type: 'device-catalog',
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
    setStatusMsg('Đang kết nối qua Internet (Signaling Server)...');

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
          await connectLan(lanMatch.lanUrl, lanMatch.deviceName);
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

        setStatusMsg('Đang kiểm tra kết nối Wi-Fi nội bộ (LAN)...');
        const lanMatch = await probeLanUrls(parsed.lanUrls || []);
        if (lanMatch) {
          await connectLan(lanMatch.lanUrl, lanMatch.deviceName);
          return;
        }
        if (parsed.publicUrl) {
          setStatusMsg('Đang kết nối qua 3G/4G/5G (Internet Tunnel)...');
          const pubMatch = await probeLanUrls([parsed.publicUrl]);
          if (pubMatch) {
            await connectLan(pubMatch.lanUrl, pubMatch.deviceName);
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
        const lanMatch = await probeLanUrls([data]);
        if (lanMatch) {
          await connectLan(lanMatch.lanUrl, lanMatch.deviceName);
          return;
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

  // Chọn ảnh/video để đồng bộ lên lưới Ảnh của App PC (để PC duyệt và Export kiểu 3uTools)
  const syncPhotosToPcBrowser = async () => {
    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images', 'videos'],
      allowsMultipleSelection: true,
      quality: 0.35,
      base64: true
    });
    if (res.canceled || !res.assets?.length) return;

    const newItems = res.assets.map((asset, idx) => ({
      id: `cat_${Date.now()}_${idx}`,
      uri: asset.uri,
      name: asset.fileName || `IMG_${Date.now()}_${idx}.${asset.type === 'video' ? 'mp4' : 'jpg'}`,
      category: asset.type === 'video' ? 'video' : 'photo',
      size: asset.fileSize || 0,
      mimeType: asset.mimeType || (asset.type === 'video' ? 'video/mp4' : 'image/jpeg'),
      thumbBase64: asset.type === 'image' ? asset.base64 || null : null
    }));

    const merged = [...newItems, ...syncedCatalog];
    setSyncedCatalog(merged);
    if (lanWsRef.current?.readyState === 1) {
      sendCatalogToPc(lanWsRef.current, merged);
      setStatusMsg(`Đã đồng bộ ${newItems.length} ảnh/video lên tab Photos của PC!`);
    }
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
      sendCatalogToPc(lanWsRef.current, merged);
      setStatusMsg(`Đã đồng bộ ${newItems.length} tài liệu lên tab Files của PC!`);
    }
  };

  const sendSingleFile = async ({ uri, name, mimeType }) => {
    try {
      setProgress({ label: `Đang gửi ${name}`, percent: 0 });
      if (connectionMode === 'LAN') {
        await uploadFileOverLan({
          lanUrl: activeLanUrl,
          fileUri: uri,
          fileName: name,
          mimeType,
          deviceName: myDeviceName,
          onProgress: (percent) => setProgress({ label: `LAN • ${name}`, percent })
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

  const pickMediaAndSend = async () => {
    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images', 'videos'],
      allowsMultipleSelection: true,
      quality: 1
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
          <Text style={styles.subtitle}>Quản lý & truyền file không dây</Text>
        </View>
        <View style={[styles.badge, connectionMode ? styles.badgeOnline : styles.badgeIdle]}>
          <Text style={styles.badgeText}>
            {connectionMode === 'LAN'
              ? 'Wi-Fi LAN'
              : connectionMode === 'INTERNET'
              ? 'Internet P2P'
              : 'Chưa kết nối'}
          </Text>
        </View>
      </View>

      <View style={styles.body}>
        <Text style={styles.status}>{statusMsg}</Text>

        {!connectionMode ? (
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
        ) : (
          <View style={{ flex: 1 }}>
            <View style={styles.card}>
              <View style={styles.rowBetween}>
                <Text style={styles.cardTitle}>PC: {pcName}</Text>
                <TouchableOpacity onPress={disconnectAll}>
                  <Text style={{ color: '#dc2626', fontWeight: '700' }}>Ngắt kết nối</Text>
                </TouchableOpacity>
              </View>

              {connectionMode === 'LAN' && (
                <View style={[styles.actionRow, { marginBottom: 10 }]}>
                  <TouchableOpacity style={[styles.syncBtn, { flex: 1 }]} onPress={syncPhotosToPcBrowser}>
                    <Text style={styles.btnText}>Đồng bộ Ảnh cho PC ({syncedCatalog.length})</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={[styles.syncBtn, { flex: 1, backgroundColor: '#0284c7' }]} onPress={syncDocumentsToPcBrowser}>
                    <Text style={styles.btnText}>Đồng bộ Tệp cho PC</Text>
                  </TouchableOpacity>
                </View>
              )}

              <View style={styles.actionRow}>
                <TouchableOpacity style={[styles.primaryBtn, { flex: 1 }]} onPress={pickMediaAndSend}>
                  <Text style={styles.btnText}>Xuất Ảnh / Video</Text>
                </TouchableOpacity>
                <TouchableOpacity style={[styles.secondaryBtn, { flex: 1 }]} onPress={pickDocumentAndSend}>
                  <Text style={styles.secondaryBtnText}>Xuất Tài liệu</Text>
                </TouchableOpacity>
              </View>

              {progress && (
                <View style={{ marginTop: 12 }}>
                  <Text style={styles.muted}>
                    {progress.label} ({progress.percent}%)
                  </Text>
                  <View style={styles.progressTrack}>
                    <View style={[styles.progressFill, { width: `${progress.percent}%` }]} />
                  </View>
                </View>
              )}
            </View>

            <View style={[styles.card, { flex: 1 }]}>
              <Text style={styles.cardTitle}>
                {connectionMode === 'LAN' ? 'Tệp PC nhập vào ĐT (Import)' : 'Tệp đã nhận qua Internet'}
              </Text>
              <FlatList
                data={connectionMode === 'LAN' ? pcSharedFiles : receivedRemoteFiles}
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
                        connectionMode === 'LAN'
                          ? handleDownloadFromPc(item)
                          : Sharing.shareAsync(item.uri)
                      }
                    >
                      <Text style={styles.downloadBtnText}>Tải & Lưu</Text>
                    </TouchableOpacity>
                  </View>
                )}
              />
            </View>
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
    paddingVertical: 16,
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
  btnText: { color: '#ffffff', fontWeight: '700', fontSize: 14 },
  secondaryBtnText: { color: '#0f172a', fontWeight: '700', fontSize: 14 },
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
  progressFill: { height: '100%', backgroundColor: '#16a34a' },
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
  cancelScanBtn: { backgroundColor: '#dc2626', padding: 14, borderRadius: 12, alignItems: 'center', marginBottom: 20 }
});
