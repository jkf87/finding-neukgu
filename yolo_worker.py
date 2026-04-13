#!/usr/bin/env python3
"""YOLO 동물 감지 워커 — stdin JSON → stdout JSON

stdin으로 JSON 명령을 받아 YOLOv8n 추론 결과를 stdout JSON으로 반환.
초기 모델 로딩 완료 후 {"status":"ready"} 를 출력.

명령 형식:
  {"cmd":"detect","image_base64":"...","cctv_id":"...","cctv_name":"...","request_id":"..."}

응답 형식:
  성공: {"cctv_id":"...","detections":[...],"count":N,"request_id":"..."}
  실패: {"error":"...","request_id":"..."}
"""

import sys
import json
import base64
import tempfile
import os

TARGET_CLASSES = {
    'dog', 'cat', 'bird', 'horse', 'sheep', 'cow', 'elephant', 'bear', 'zebra', 'giraffe',
    'person', 'bicycle', 'motorcycle', 'car', 'bus', 'truck'
}

ENTITY_GROUPS = {
    'dog': 'animal', 'cat': 'animal', 'bird': 'animal', 'horse': 'animal', 'sheep': 'animal',
    'cow': 'animal', 'elephant': 'animal', 'bear': 'animal', 'zebra': 'animal', 'giraffe': 'animal',
    'person': 'human', 'bicycle': 'vehicle', 'motorcycle': 'vehicle', 'car': 'vehicle', 'bus': 'vehicle', 'truck': 'vehicle'
}


def send(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + '\n')
    sys.stdout.flush()


def main():
    # ── 1) ultralytics 로드 ──
    try:
        from ultralytics import YOLO
    except ImportError:
        send({'error': 'ultralytics not installed. Run: pip install -r requirements.txt'})
        sys.exit(1)

    # ── 2) 모델 로드 ──
    try:
        model = YOLO('yolov8n.pt')
    except Exception as e:
        send({'error': f'Model load failed: {e}'})
        sys.exit(1)

    send({'status': 'ready'})

    # ── 3) 명령 루프 ──
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            cmd = json.loads(line)
        except json.JSONDecodeError as e:
            send({'error': f'Invalid JSON: {e}'})
            continue

        req_id = cmd.get('request_id', '')

        if cmd.get('cmd') != 'detect':
            send({'error': f'Unknown cmd: {cmd.get("cmd")}', 'request_id': req_id})
            continue

        try:
            img_b64 = cmd.get('image_base64', '')
            if not img_b64:
                send({'error': 'No image_base64', 'request_id': req_id})
                continue

            img_bytes = base64.b64decode(img_b64)
            fd, tmp_path = tempfile.mkstemp(suffix='.jpg')
            try:
                with os.fdopen(fd, 'wb') as f:
                    f.write(img_bytes)

                results = model(tmp_path, verbose=False)
                detections = []
                for r in results:
                    for box in r.boxes:
                        cls_id = int(box.cls[0])
                        cls_name = model.names.get(cls_id, f'cls_{cls_id}')
                        if cls_name not in TARGET_CLASSES:
                            continue
                        conf = float(box.conf[0])
                        x1, y1, x2, y2 = (float(v) for v in box.xyxy[0])
                        detections.append({
                            'class': cls_name,
                            'entity_group': ENTITY_GROUPS.get(cls_name, 'unknown'),
                            'confidence': round(conf, 3),
                            'bbox': {'x1': round(x1, 1), 'y1': round(y1, 1),
                                     'x2': round(x2, 1), 'y2': round(y2, 1)}
                        })

                send({
                    'cctv_id': cmd.get('cctv_id', ''),
                    'cctv_name': cmd.get('cctv_name', ''),
                    'detections': detections,
                    'count': len(detections),
                    'request_id': req_id
                })
            finally:
                os.unlink(tmp_path)

        except Exception as e:
            send({'error': f'Detection failed: {e}', 'request_id': req_id})


if __name__ == '__main__':
    main()
