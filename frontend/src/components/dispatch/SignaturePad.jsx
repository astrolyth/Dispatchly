import { useEffect, useRef, useState } from 'react';

// Emits a PNG data URL on stroke end, null on clear.
export function SignaturePad({ onChange }) {
  const canvas = useRef(null);
  const drawing = useRef(false);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const [reset, setReset] = useState(false);

  // Backing store = displayed size x devicePixelRatio, or the signature is blurry on a phone.
  // A resize (rotation) invalidates the strokes, so it clears and says so.
  useEffect(() => {
    const c = canvas.current;
    const size = () => {
      const ratio = window.devicePixelRatio || 1;
      c.width = c.clientWidth * ratio;
      c.height = c.clientHeight * ratio;
      const ctx = c.getContext('2d');
      ctx.scale(ratio, ratio);
      ctx.lineWidth = 2.5;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.strokeStyle = '#111827';
    };
    size();
    let w = c.clientWidth;
    const ro = new ResizeObserver(() => {
      if (c.clientWidth === w) return;
      w = c.clientWidth;
      size();
      onChangeRef.current(null);
      setReset(true);
    });
    ro.observe(c);
    return () => ro.disconnect();
  }, []);

  const point = (e) => {
    const r = canvas.current.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  const down = (e) => {
    if (e.button !== 0) return; // right-click must not draw
    setReset(false);
    canvas.current.setPointerCapture(e.pointerId);
    drawing.current = true;
    const ctx = canvas.current.getContext('2d');
    const [x, y] = point(e);
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + 0.01, y); // a tap leaves a dot
    ctx.stroke();
  };
  const move = (e) => {
    if (!drawing.current) return;
    const ctx = canvas.current.getContext('2d');
    const [x, y] = point(e);
    ctx.lineTo(x, y);
    ctx.stroke();
  };
  const up = () => {
    if (!drawing.current) return;
    drawing.current = false;
    onChange(canvas.current.toDataURL('image/png'));
  };
  const clear = () => {
    const c = canvas.current;
    c.getContext('2d').clearRect(0, 0, c.width, c.height);
    setReset(false);
    onChange(null);
  };

  return (
    <div className="space-y-2">
      <canvas
        ref={canvas}
        aria-label="Customer signature"
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        style={{ touchAction: 'none' }}
        className="w-full h-40 bg-white border border-gray-300 rounded-lg"
      />
      {reset && (
        <p className="text-xs text-amber-700">
          The screen size changed, so the signature was cleared. Please sign again.
        </p>
      )}
      <button type="button" onClick={clear} className="btn w-full min-h-[44px]">
        Clear signature
      </button>
    </div>
  );
}
