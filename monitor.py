import json
import subprocess
import tkinter as tk
from datetime import datetime, timedelta, timezone
from os import environ
from pathlib import Path
from queue import Empty, SimpleQueue
from threading import Thread
from tkinter import ttk


ROOT = Path(__file__).resolve().parent
KST = timezone(timedelta(hours=9))
REFRESH_MS = 3000
BG = '#111a1d'
PANEL = '#1b292d'
TEXT = '#e7eeef'
MUTED = '#a9bbbf'
ACCENT = '#a7ead1'
WARNING = '#ffbfaa'


def read_snapshot(action=None):
    command = ['node', '--env-file-if-exists=.env', 'scripts/monitor-status.mjs']
    if action is not None:
        command.append(action)
    result = subprocess.run(
        command, cwd=ROOT, capture_output=True, encoding='utf-8', check=True,
        timeout=8, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
    )
    return json.loads(result.stdout)


def start_from_monitor():
    # A Windows file lock releases automatically if a monitor closes mid-launch.
    import msvcrt

    directory = Path(environ.get('LOCALAPPDATA') or Path.home()) / 'HUMA' / 'runtime'
    directory.mkdir(parents=True, exist_ok=True)
    with (directory / 'monitor-start.lock').open('a+b') as lock:
        lock.seek(0)
        try:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            snapshot = read_snapshot()
            snapshot['notice'] = '다른 모니터에서 휴마를 켜고 있어요.'
            return snapshot
        return read_snapshot('start')


def human_bytes(amount):
    if amount < 1024:
        return f'{amount:,} B'
    for unit in ('KiB', 'MiB', 'GiB', 'TiB'):
        amount /= 1024
        if amount < 1024:
            return f'{amount:,.1f} {unit}'
    return f'{amount:,.1f} TiB'


def log_row(entry):
    date = datetime.fromisoformat(entry['at']).astimezone(KST).strftime('%m-%d %H:%M:%S')
    event = entry['event']
    label = {
        'started': '서버 시작', 'stopped': '서버 종료', 'start_failed': '시작 실패',
        'stopping': '종료 요청', 'control_failed': '서버 제어 실패', 'conversation': '새 대화',
        'turn': '대화 요청', 'request_error': '요청 실패',
    }.get(event, event)
    details = []
    if 'port' in entry:
        details.append(f"포트 {entry['port']}")
    if 'pid' in entry:
        details.append(f"PID {entry['pid']}")
    if 'code' in entry:
        details.append(entry['code'])
    if 'status' in entry:
        details.append(f"HTTP {entry['status']}")
    if entry.get('mode') in ('text', 'voice'):
        details.append('텍스트' if entry['mode'] == 'text' else '음성')
    if entry.get('web') in ('verified', 'failed'):
        details.append('웹 확인' if entry['web'] == 'verified' else '웹 확인 실패')
    if 'ms' in entry:
        details.append(f"{entry['ms']:,} ms")
    failed = event in ('start_failed', 'control_failed', 'request_error') or entry.get('status', 0) >= 400 or entry.get('web') == 'failed'
    return (date, label, ' · '.join(details)), failed


class Monitor(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title('휴마 서버 모니터')
        self.geometry('840x570')
        self.minsize(660, 430)
        self.configure(bg=BG)
        self.option_add('*Font', ('Malgun Gothic', 10))
        self.results = SimpleQueue()
        self.refresh_timer = None
        self.visible_logs = None
        self.busy = False

        style = ttk.Style(self)
        style.theme_use('clam')
        style.configure('Treeview', background=PANEL, fieldbackground=PANEL, foreground=TEXT, rowheight=27)
        style.configure('Treeview.Heading', background='#2b3f45', foreground=TEXT)
        style.map('Treeview', background=[('selected', '#356357')], foreground=[('selected', TEXT)])

        content = tk.Frame(self, bg=BG, padx=20, pady=16)
        content.pack(fill='both', expand=True)
        header = tk.Frame(content, bg=BG)
        header.pack(fill='x', pady=(0, 14))
        tk.Label(header, text='휴마 서버', bg=BG, fg=TEXT, font=('Malgun Gothic', 17, 'bold')).pack(side='left')
        self.refresh_button = ttk.Button(header, text='새로고침', command=self.refresh)
        self.refresh_button.pack(side='right')
        self.stop_button = ttk.Button(header, text='끄기', command=lambda: self.refresh('stop'))
        self.stop_button.pack(side='right', padx=(0, 6))
        self.start_button = ttk.Button(header, text='켜기', command=lambda: self.refresh('start'))
        self.start_button.pack(side='right', padx=(0, 6))
        self.updated = tk.Label(header, text='', bg=BG, fg=MUTED)
        self.updated.pack(side='right', padx=12)

        panels = tk.Frame(content, bg=BG)
        panels.pack(fill='x', pady=(0, 14))
        self.panels = panels
        self.notice = tk.Label(content, bg=BG, fg=WARNING, anchor='w')
        self.cards = {}
        for index, title in enumerate(('서버 상태', '저장 사용량', '대화 기록')):
            panels.grid_columnconfigure(index, weight=1, uniform='metrics')
            card = tk.Frame(panels, bg=PANEL, padx=12, pady=10)
            card.grid(row=0, column=index, padx=(0, 10 if index < 2 else 0), sticky='nsew')
            tk.Label(card, text=title, bg=PANEL, fg=MUTED, anchor='w').pack(fill='x')
            value = tk.Label(card, text='확인 중', bg=PANEL, fg=TEXT, anchor='w', font=('Malgun Gothic', 15, 'bold'))
            value.pack(fill='x', pady=(3, 2))
            detail = tk.Label(card, text='', bg=PANEL, fg=MUTED, anchor='w')
            detail.pack(fill='x')
            self.cards[title] = value, detail

        tk.Label(content, text='최근 서버 로그', bg=BG, fg=TEXT, font=('Malgun Gothic', 11, 'bold')).pack(anchor='w')
        table = tk.Frame(content, bg=BG)
        table.pack(fill='both', expand=True, pady=(6, 0))
        self.logs = ttk.Treeview(table, columns=('time', 'event', 'detail'), show='headings', selectmode='browse')
        for column, heading, width in (
            ('time', '시간 (KST)', 145), ('event', '항목', 125), ('detail', '상세', 350),
        ):
            self.logs.heading(column, text=heading, anchor='w')
            self.logs.column(column, width=width, minwidth=100, stretch=column == 'detail')
        self.logs.tag_configure('warning', foreground=WARNING)
        scrollbar = ttk.Scrollbar(table, orient='vertical', command=self.logs.yview)
        self.logs.configure(yscrollcommand=scrollbar.set)
        scrollbar.pack(side='right', fill='y')
        self.logs.pack(side='left', fill='both', expand=True)
        self.set_logs([], '로그를 불러오는 중이에요.')
        self.refresh()

    def refresh(self, action=None):
        if self.busy:
            return
        self.busy = True
        if self.refresh_timer is not None:
            self.after_cancel(self.refresh_timer)
            self.refresh_timer = None
        self.refresh_button.state(['disabled'])
        self.set_controls(False, False)
        if action is not None:
            self.show_notice(None)
            self.set_card('서버 상태', '켜는 중' if action == 'start' else '끄는 중', '', WARNING)
        Thread(target=self.collect, args=(action,), daemon=True).start()
        self.after(80, self.show_result)

    def collect(self, action):
        try:
            snapshot = start_from_monitor() if action == 'start' else read_snapshot(action)
            self.results.put((snapshot, None))
        except FileNotFoundError:
            self.results.put((None, 'Node.js를 찾을 수 없어요.'))
        except (subprocess.SubprocessError, OSError, ValueError):
            self.results.put((None, '상태를 불러오지 못했어요.'))

    def show_result(self):
        try:
            snapshot, error = self.results.get_nowait()
        except Empty:
            self.after(80, self.show_result)
            return
        if error:
            self.set_card('서버 상태', '확인 실패', error, WARNING)
            self.set_card('저장 사용량', '확인 실패', '')
            self.set_card('대화 기록', '확인 실패', '')
            self.set_logs([], error)
            self.show_notice(None)
        else:
            self.show_snapshot(snapshot)
            self.show_notice(snapshot.get('notice'))
        self.busy = False
        self.updated.configure(text=datetime.now(KST).strftime('%H:%M:%S 갱신'))
        self.refresh_button.state(['!disabled'])
        self.refresh_timer = self.after(REFRESH_MS, self.refresh)

    def set_card(self, title, text, detail, color=TEXT):
        value, caption = self.cards[title]
        value.configure(text=text, fg=color)
        caption.configure(text=detail)

    def set_controls(self, can_start, can_stop):
        self.start_button.state(['!disabled'] if can_start else ['disabled'])
        self.stop_button.state(['!disabled'] if can_stop else ['disabled'])

    def show_notice(self, text):
        if text:
            self.notice.configure(text=text)
            self.notice.pack(before=self.panels, fill='x', pady=(0, 7))
        else:
            self.notice.pack_forget()

    def set_logs(self, rows, empty):
        view = rows if rows else [(('', '', empty), False)]
        if view == self.visible_logs:
            return
        self.visible_logs = view
        self.logs.delete(*self.logs.get_children())
        for values, failed in view:
            self.logs.insert('', 'end', values=values, tags=('warning',) if failed else ())

    def show_snapshot(self, snapshot):
        server = snapshot['server']
        port = snapshot['port']
        address = f'127.0.0.1:{port}' if port is not None else '포트 확인 중'
        state = server['state']
        self.set_controls(server.get('canStart', False), server.get('canStop', False))
        if state == 'online':
            self.set_card('서버 상태', 'ON · 실행 중', f"{address} · PID {server['pid']}", ACCENT)
        elif state == 'offline':
            self.set_card('서버 상태', 'OFF · 꺼짐', address, MUTED)
        elif state == 'stopping':
            self.set_card('서버 상태', '종료 중', '진행 중인 요청을 마치는 중이에요.', WARNING)
        else:
            label = '포트 사용 중' if state == 'occupied' else '응답 확인 불가'
            self.set_card('서버 상태', label, address, WARNING)

        storage = snapshot['storage']
        if storage is None:
            self.set_card('저장 사용량', '확인 실패', '')
        else:
            db = storage['databaseBytes']
            log = storage['logBytes']
            self.set_card('저장 사용량', human_bytes(db + log), f'DB {human_bytes(db)} · 로그 {human_bytes(log)}')
        if storage is None or storage['conversations'] is None:
            self.set_card('대화 기록', '확인 실패', '')
        else:
            self.set_card('대화 기록', f"{storage['conversations']:,}개 대화", f"{storage['turns']:,}턴")

        logs = snapshot['logs']
        self.set_logs([log_row(entry) for entry in logs or []],
                      '로그를 읽을 수 없어요.' if logs is None else '아직 저장된 로그가 없어요.')


if __name__ == '__main__':
    Monitor().mainloop()
