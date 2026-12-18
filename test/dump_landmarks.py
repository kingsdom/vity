# 导出真实模型在几种场景下的逐帧关键点，给 camera.js 的判定逻辑回放
import sys, json, math
import numpy as np, mediapipe as mp
from PIL import Image
from mediapipe.tasks import python as mpt
from mediapipe.tasks.python import vision
model = sys.argv[1]
def run(path, step, n=45):
    lm = vision.PoseLandmarker.create_from_options(vision.PoseLandmarkerOptions(base_options=mpt.BaseOptions(model_asset_path=model), running_mode=vision.RunningMode.VIDEO, num_poses=1))
    src = Image.open(path).convert('RGB'); W, H = src.size; frames = []
    for f in range(n):
        c = Image.new('RGB', (W + n * abs(step), H), (40, 40, 40)); c.paste(src, (f * step, 0))
        r = lm.detect_for_video(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.asarray(c)), f * 33)
        frames.append({'w': c.size[0], 'h': c.size[1], 'poses': [[{'x': q.x, 'y': q.y, 'z': q.z, 'visibility': q.visibility} for q in p] for p in r.pose_landmarks]})
    return frames
out = {'still_full': run(sys.argv[2], 0), 'moving_full': run(sys.argv[2], 10), 'still_half': run(sys.argv[3], 0)}
json.dump(out, open(__import__('os').path.join(__import__('os').path.dirname(__file__), 'frames.json'), 'w'))
print({k: sum(1 for f in v if f['poses']) for k, v in out.items()})
