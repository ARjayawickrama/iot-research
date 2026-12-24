from pathlib import Path
import secrets
import threading

import numpy as np
import pandas as pd
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel

app = FastAPI(title="Signa Dual-Hand Dataset API")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

DATA_DIR = Path(__file__).resolve().parent
CSV_LOCK = threading.Lock()

NUM_FINGERS = 10
MAX_LABEL_ID = 2**31 - 1
FINGER_NAMES = [
    "R_Pinky", "R_Ring", "R_Middle", "R_Index", "R_Thumb",
    "L_Pinky", "L_Ring", "L_Middle", "L_Index", "L_Thumb",
]
DEFAULT_FLAT_ADC = np.array([190, 190, 190, 190, 230, 190, 190, 190, 190, 230], dtype=float)
DEFAULT_BENT_ADC = np.array([170, 170, 170, 170, 200, 170, 170, 170, 170, 200], dtype=float)
DATASET_PATH = DATA_DIR / "data.csv"

DIR_TO_ID = {
    "CENTER": 0,
    "UP": 1,
    "DOWN": 2,
    "LEFT": 3,
    "RIGHT": 4,
}

MPU_COLUMNS = [
    "r_mpu_ok", "r_roll", "r_pitch", "r_dir",
    "l_mpu_ok", "l_roll", "l_pitch", "l_dir",
]
FLEX_FEATURE_COLUMNS = (
    [f"pct_{i}" for i in range(NUM_FINGERS)]
    + [f"raw_{i}" for i in range(NUM_FINGERS)]
    + [f"bent_{i}" for i in range(NUM_FINGERS)]
)
DATASET_COLUMNS = FLEX_FEATURE_COLUMNS + ["label", "message"] + MPU_COLUMNS + ["sample_source"]


class MpuSample(BaseModel):
    ok: bool | int = 0
    roll: float = 0.0
    pitch: float = 0.0
    dir: str = "CENTER"


class DualFlexPayload(BaseModel):
    bent: list[int] | None = None
    raw: list[float] | None = None
    pct: list[float] | None = None
    flat_adc: list[float] | None = None
    bent_adc: list[float] | None = None
    right_bent: list[int] | None = None
    left_bent: list[int] | None = None
    right_raw: list[float] | None = None
    left_raw: list[float] | None = None
    right_pct: list[float] | None = None
    left_pct: list[float] | None = None
    right_mpu: MpuSample | None = None
    left_mpu: MpuSample | None = None


class CollectSamplePayload(DualFlexPayload):
    message: str = ""


def normalize_dir(direction: str | None) -> str:
    cleaned = (direction or "CENTER").strip().upper()
    return cleaned if cleaned in DIR_TO_ID else "CENTER"


def merge_10(combined, right, left, fill=0.0):
    if combined is not None and len(combined) == NUM_FINGERS:
        return np.array(combined, dtype=float)
    r = np.array(right, dtype=float) if right is not None and len(right) == 5 else np.full(5, fill)
    l = np.array(left, dtype=float) if left is not None and len(left) == 5 else np.full(5, fill)
    return np.concatenate([r, l])


def extract_pct_raw_bent(payload: DualFlexPayload):
    flat_adc = (
        np.array(payload.flat_adc, dtype=float)
        if payload.flat_adc is not None and len(payload.flat_adc) == NUM_FINGERS
        else DEFAULT_FLAT_ADC.copy()
    )
    bent_adc = (
        np.array(payload.bent_adc, dtype=float)
        if payload.bent_adc is not None and len(payload.bent_adc) == NUM_FINGERS
        else DEFAULT_BENT_ADC.copy()
    )

    if payload.pct is not None and len(payload.pct) == NUM_FINGERS:
        pct = np.clip(np.array(payload.pct, dtype=float), 0.0, 100.0)
    elif payload.right_pct is not None and payload.left_pct is not None:
        pct = np.clip(merge_10(None, payload.right_pct, payload.left_pct, 0.0), 0.0, 100.0)
    else:
        pct = None

    if payload.raw is not None and len(payload.raw) == NUM_FINGERS:
        raw = np.array(payload.raw, dtype=float)
    elif payload.right_raw is not None and payload.left_raw is not None:
        raw = merge_10(None, payload.right_raw, payload.left_raw, 0.0)
    elif pct is not None:
        raw = flat_adc + (pct / 100.0) * (bent_adc - flat_adc)
    else:
        pct = np.zeros(NUM_FINGERS)
        raw = flat_adc.copy()

    if pct is None:
        den = bent_adc - flat_adc
        pct = (
            np.divide(raw - flat_adc, den, out=np.zeros(NUM_FINGERS), where=np.abs(den) > 1e-6)
            * 100.0
        )
        pct = np.clip(pct, 0.0, 100.0)

    if payload.bent is not None and len(payload.bent) == NUM_FINGERS:
        bent = np.array([1.0 if value else 0.0 for value in payload.bent])
    elif payload.right_bent is not None or payload.left_bent is not None:
        bent = merge_10(None, payload.right_bent, payload.left_bent, 0.0)
        bent = np.array([1.0 if value else 0.0 for value in bent])
    else:
        bent = (pct >= 60.0).astype(float)

    return pct, raw, bent


def load_dataset() -> pd.DataFrame:
    if not DATASET_PATH.is_file() or DATASET_PATH.stat().st_size == 0:
        pd.DataFrame(columns=DATASET_COLUMNS).to_csv(DATASET_PATH, index=False)
    df = pd.read_csv(DATASET_PATH)
    required = FLEX_FEATURE_COLUMNS + ["label", "message"]
    missing = [column for column in required if column not in df.columns]
    if missing:
        raise RuntimeError(f"data.csv is missing columns: {', '.join(missing)}")

    missing_dataset_columns = [column for column in DATASET_COLUMNS if column not in df.columns]
    if missing_dataset_columns:
        with CSV_LOCK:
            df = pd.read_csv(DATASET_PATH)
            for column in DATASET_COLUMNS:
                if column not in df.columns:
                    df[column] = np.nan
            extra_columns = [column for column in df.columns if column not in DATASET_COLUMNS]
            df = df.reindex(columns=DATASET_COLUMNS + extra_columns)
            df.to_csv(DATASET_PATH, index=False)
    return df


load_dataset()


@app.get("/", include_in_schema=False)
def ui():
    return FileResponse("index.html")


@app.get("/health")
def health():
    return {
        "status": "ok",
        "fingers": NUM_FINGERS,
        "order": FINGER_NAMES,
        "dataset_rows": len(load_dataset()),
        "dataset_file": str(DATASET_PATH),
    }


@app.get("/dataset/stats")
def dataset_stats():
    csv_path = Path(DATASET_PATH)
    if not csv_path.exists():
        return {"file": str(csv_path), "rows": 0, "counts": []}
    df = pd.read_csv(csv_path)
    counts = (
        df.groupby(["label", "message"]).size().reset_index(name="count").to_dict(orient="records")
        if {"label", "message"}.issubset(df.columns)
        else []
    )
    sources = (
        df["sample_source"].fillna("unknown").value_counts().rename_axis("source").reset_index(name="count").to_dict(orient="records")
        if "sample_source" in df.columns
        else []
    )
    return {"file": str(csv_path), "rows": len(df), "counts": counts, "sources": sources}


@app.get("/dataset/download")
def download_dataset():
    load_dataset()
    return FileResponse(
        path=DATASET_PATH,
        filename=DATASET_PATH.name,
        media_type="text/csv",
    )


@app.post("/collect")
def collect_sample(payload: CollectSamplePayload):
    pct, raw, bent = extract_pct_raw_bent(payload)
    msg = (payload.message or "").strip()
    if not msg:
        raise HTTPException(status_code=422, detail="Enter a gesture message before collecting a sample.")

    dataset = load_dataset()
    used_labels = set(pd.to_numeric(dataset["label"], errors="coerce").dropna().astype(int))
    label = secrets.randbelow(MAX_LABEL_ID + 1)
    first_label = label
    while label in used_labels:
        label = (label + 1) % (MAX_LABEL_ID + 1)
        if label == first_label:
            raise HTTPException(status_code=503, detail="No unused random label IDs are available.")

    r_mpu = payload.right_mpu or MpuSample()
    l_mpu = payload.left_mpu or MpuSample()
    r_dir = normalize_dir(r_mpu.dir)
    l_dir = normalize_dir(l_mpu.dir)

    row = {
        **{f"pct_{i}": round(float(pct[i]), 2) for i in range(NUM_FINGERS)},
        **{f"raw_{i}": round(float(raw[i]), 2) for i in range(NUM_FINGERS)},
        **{f"bent_{i}": float(bent[i]) for i in range(NUM_FINGERS)},
        "label": label,
        "message": msg,
        "sample_source": "real",
        "r_mpu_ok": int(bool(r_mpu.ok)),
        "r_roll": round(float(r_mpu.roll), 2),
        "r_pitch": round(float(r_mpu.pitch), 2),
        "r_dir": r_dir,
        "l_mpu_ok": int(bool(l_mpu.ok)),
        "l_roll": round(float(l_mpu.roll), 2),
        "l_pitch": round(float(l_mpu.pitch), 2),
        "l_dir": l_dir,
    }

    csv_path = Path(DATASET_PATH)
    row_df = pd.DataFrame([row]).reindex(columns=dataset.columns)

    with CSV_LOCK:
        write_header = not csv_path.exists() or csv_path.stat().st_size == 0
        row_df.to_csv(csv_path, mode="a", header=write_header, index=False)
        total_rows = sum(1 for _ in csv_path.open("r", encoding="utf-8")) - 1

    return {
        "status": "collected",
        "file": str(csv_path),
        "total_rows": total_rows,
        "label": label,
        "message": msg,
        "bent_10": [int(x) for x in bent],
        "r_mpu_ok": int(bool(r_mpu.ok)),
        "r_dir": r_dir,
        "l_mpu_ok": int(bool(l_mpu.ok)),
        "l_dir": l_dir,
    }


