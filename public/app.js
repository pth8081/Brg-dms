    // (BUILD-VERSION) Giá trị này do scripts/bump-version.js tự cập nhật mỗi
    // lần tăng phiên bản (giống cách nó sửa nhãn "DMS vX.Y" trong index.html)
    // — KHÔNG sửa tay. Dùng để so sánh với /api/version lúc tải trang: nếu
    // lệch nghĩa là bundle public/app.min.js đang chạy trong trình duyệt cũ
    // hơn server thật (quên `npm run build` trước khi deploy, hoặc trình
    // duyệt/CDN còn cache bản cũ) — hiện banner rõ ràng thay vì để lỗi khó
    // hiểu (VD gọi API theo hợp đồng cũ bị server mới từ chối) không rõ nguyên nhân.
    const CLIENT_BUILD_VERSION = '8.38.0';
    async function checkClientBuildVersion() {
      try {
        const res = await fetch('/api/version');
        const data = await res.json();
        if (data.version && data.version !== CLIENT_BUILD_VERSION) {
          // Chỉ hiện "vX.Y" (bỏ ".0" patch luôn cố định) cho khớp định dạng
          // nhãn phiên bản hiển thị ở mọi nơi khác trong app (tiêu đề trang,
          // header "DMS vX.Y") — so sánh lệch/không lệch ở trên vẫn dùng chuỗi
          // đầy đủ từ package.json, chỉ format lại phần hiển thị cho người dùng.
          const shortLabel = v => String(v || '').replace(/\.0$/, '');
          const banner = document.createElement('div');
          banner.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;background:#b91c1c;color:#fff;padding:12px 16px;text-align:center;font-weight:600;font-size:14px;';
          banner.textContent = `Giao diện đang dùng phiên bản cũ (bundle v${shortLabel(CLIENT_BUILD_VERSION)}, máy chủ đang chạy v${shortLabel(data.version)}) — vui lòng tải lại trang (Ctrl+Shift+R) để tránh lỗi thao tác.`;
          document.body.prepend(banner);
        }
      } catch (e) { /* không chặn tải trang nếu kiểm tra này lỗi */ }
    }
    checkClientBuildVersion();

    // (PWA) Đăng ký service worker "vỏ ứng dụng" — xem public/sw.js. Chỉ chạy
    // khi trình duyệt hỗ trợ, và tự bỏ qua lỗi (VD trang mở qua file://, hoặc
    // môi trường không hỗ trợ) — không chặn tải trang.
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('/sw.js').catch(() => {});
      });
    }

    // --- KHỞI TẠO STATE & CLIENT DATABASE ---
    const DB = {
      depts: [], cats: [], users: [], docs: [],
      workflows: [], deptWorkflows: {},
      emailConfig: {}, systemLogs: [],
      maxPdfSizeMB: 20, ldapConfig: {}, syncVersions: {},
      permissionGroups: [],
      docUploadConfig: { allowedExt: ['pdf'] },
      contractUploadConfig: { allowedExt: [] }
    };

    // Dữ liệu module Quản Lý Bản Quyền — độc lập với DB ở trên, tải riêng khi
    // admin mở module (không tải kèm bootstrap chính vì chỉ admin dùng tới).
    const licenseDB = { companies: [], orgUnits: [], employees: [], softwareCatalog: [], licenseBatches: [], licenseCodes: [], licenseCodeAssignments: [], purchaseRounds: [], purchaseRoundItems: [], purchaseRegistrations: [], budgetRounds: [], budgetRoundItems: [], budgetRegistrations: [], budgetActuals: [], budgetItemCatalog: [], adAccounts: [], adLastSyncAt: null, bulkAllocationRequests: [], bulkAllocationItems: [], licenseControlConfig: null, licenseControlRunState: null, loaded: false };
    // Dữ liệu Cổng tự phục vụ (Ngân sách + Kỳ mua) — dành cho tài khoản có
    // phạm vi công ty/đơn vị, tải từ endpoint riêng chỉ trả về đúng phạm vi.
    const licensePortalDB = { scope: null, companies: [], orgUnits: [], softwareCatalog: [], purchaseRounds: [], purchaseRoundItems: [], purchaseRegistrations: [], budgetRounds: [], budgetRoundItems: [], budgetRegistrations: [], budgetItemCatalog: [], licenseUsage: [], loaded: false };
    let licenseExpandedNodes = new Set();
    // Danh sách Kỳ mua/Kỳ ngân sách trước đây luôn bung hết bảng hạng mục của
    // MỌI kỳ cùng lúc — với vài chục kỳ theo thời gian sử dụng trang sẽ dài
    // hàng nghìn px. Theo đúng cơ chế Set thu/phóng đã dùng cho cây tổ chức
    // (licenseExpandedNodes) — mặc định đóng, bấm vào từng kỳ mới xổ bảng.
    let expandedPurchaseRounds = new Set();
    let expandedBudgetRounds = new Set();
    // --- Chọn nhiều dòng để Duyệt/Từ chối/Yêu cầu bổ sung hàng loạt — 2 bảng
    // Duyệt đăng ký mua (adminReg) và Ngân sách (budgetReg), mirror y hệt cơ
    // chế budget2SelectedIds của module Ngân sách. Chỉ áp dụng cho dòng đang
    // Chờ duyệt VÀ người xem có quyền quyết định (không phải người tạo) —
    // checkbox chỉ hiện ở những dòng đó, xem renderAdminRegistrationsTable/
    // renderBudgetRegistrationsTable.
    const licenseRegSelectedIds = { adminReg: new Set(), budgetReg: new Set() };
    function onLicenseRegRowCheckToggle(key, id, checked) {
      if (checked) licenseRegSelectedIds[key].add(id); else licenseRegSelectedIds[key].delete(id);
      licenseRegRenderBulkBar(key);
    }
    // "Chọn tất cả" chỉ tác động các dòng ĐANG HIỂN THỊ có checkbox (đúng
    // những gì người dùng nhìn thấy trên trang hiện tại).
    function onLicenseRegSelectAllToggle(key, checked) {
      document.querySelectorAll(`[data-license-reg-check="${key}"]`).forEach(cb => {
        cb.checked = checked;
        const id = Number(cb.getAttribute('data-id'));
        if (checked) licenseRegSelectedIds[key].add(id); else licenseRegSelectedIds[key].delete(id);
      });
      licenseRegRenderBulkBar(key);
    }
    const LICENSE_REG_BULK_CONFIG = {
      adminReg: {
        list: () => licenseDB.purchaseRegistrations,
        approveEndpoint: id => `/api/license/registrations/${id}/approve`,
        rejectEndpoint: id => `/api/license/registrations/${id}/reject`,
        supplementEndpoint: id => `/api/license/registrations/${id}/request-supplement`,
        rerender: () => renderAdminRegistrationsTable(),
        noun: 'đăng ký'
      },
      budgetReg: {
        list: () => licenseDB.budgetRegistrations,
        approveEndpoint: id => `/api/license/budget-registrations/${id}/approve`,
        rejectEndpoint: id => `/api/license/budget-registrations/${id}/reject`,
        supplementEndpoint: id => `/api/license/budget-registrations/${id}/request-supplement`,
        rerender: () => renderBudgetRegistrationsTable(),
        noun: 'dự trù'
      }
    };
    function licenseRegRenderBulkBar(key) {
      const el = document.getElementById(key === 'budgetReg' ? 'budgetRegBulkBar' : 'adminRegBulkBar');
      if (!el) return;
      const cfg = LICENSE_REG_BULK_CONFIG[key];
      const list = cfg.list();
      const selectedIds = [...licenseRegSelectedIds[key]].filter(id => {
        const r = list.find(x => x.id === id);
        return r && r.status === 'PENDING';
      });
      if (selectedIds.length === 0) { el.innerHTML = ''; return; }
      const supplementEligible = selectedIds.filter(id => !list.find(x => x.id === id).editRequested).length;
      el.innerHTML = `
        <div class="flex flex-wrap items-center gap-2 bg-blue-50 border border-blue-200 rounded p-2">
          <span class="text-xs font-semibold text-blue-800">Đã chọn ${selectedIds.length} ${cfg.noun}:</span>
          <button ${dc('bulkDecideLicenseRegs', key, 'approve')} class="text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 px-3 py-1.5 rounded">✅ Duyệt đã chọn (${selectedIds.length})</button>
          <button ${dc('bulkDecideLicenseRegs', key, 'reject')} class="text-xs font-bold text-white bg-amber-600 hover:bg-amber-700 px-3 py-1.5 rounded">❌ Từ chối đã chọn (${selectedIds.length})</button>
          ${supplementEligible > 0 ? `<button ${dc('bulkRequestLicenseRegSupplement', key)} class="text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 px-3 py-1.5 rounded">📋 Y/c bổ sung đã chọn (${supplementEligible})</button>` : ''}
        </div>`;
    }
    async function bulkDecideLicenseRegs(key, decision) {
      const cfg = LICENSE_REG_BULK_CONFIG[key];
      const list = cfg.list();
      const ids = [...licenseRegSelectedIds[key]].filter(id => {
        const r = list.find(x => x.id === id);
        return r && r.status === 'PENDING';
      });
      if (!ids.length) return;
      const verb = decision === 'approve' ? 'Duyệt' : 'Từ chối';
      const ok = await showConfirm({ title: `${verb} hàng loạt`, message: `${verb} ${ids.length} ${cfg.noun} đang chờ duyệt đã chọn?`, danger: decision === 'reject', confirmText: verb });
      if (!ok) return;
      let okCount = 0;
      const failMsgs = [];
      for (const id of ids) {
        try {
          await apiFetch(decision === 'approve' ? cfg.approveEndpoint(id) : cfg.rejectEndpoint(id), { method: 'POST' });
          okCount++;
        } catch (err) {
          failMsgs.push(`#${id}: ${err.message}`);
        }
      }
      licenseRegSelectedIds[key].clear();
      licenseDB.loaded = false;
      await loadLicenseBootstrapData();
      cfg.rerender();
      if (failMsgs.length) {
        showToast(`Đã ${verb.toLowerCase()} ${okCount}/${ids.length} ${cfg.noun} — ${failMsgs.length} dòng lỗi: ${failMsgs.join('; ')}`, okCount ? 'warning' : 'danger');
      } else {
        showToast(`Đã ${verb.toLowerCase()} ${okCount} ${cfg.noun}.`, 'success');
      }
    }
    async function bulkRequestLicenseRegSupplement(key) {
      const cfg = LICENSE_REG_BULK_CONFIG[key];
      const list = cfg.list();
      const ids = [...licenseRegSelectedIds[key]].filter(id => {
        const r = list.find(x => x.id === id);
        return r && r.status === 'PENDING' && !r.editRequested;
      });
      if (!ids.length) return;
      const reason = await showPrompt({
        title: 'Yêu cầu bổ sung thông tin (hàng loạt)',
        message: `Nhập nội dung cần bổ sung/sửa lại — áp dụng chung cho cả ${ids.length} ${cfg.noun} đã chọn. Mỗi dòng sẽ được mở khóa sửa đúng 1 lần.`,
        placeholder: 'VD: Bổ sung số lượng đúng theo nhu cầu thực tế...',
        required: true
      });
      if (reason === null) return;
      let okCount = 0;
      const failMsgs = [];
      for (const id of ids) {
        try {
          await apiFetch(cfg.supplementEndpoint(id), { method: 'POST', body: JSON.stringify({ reason: reason.trim() }) });
          okCount++;
        } catch (err) {
          failMsgs.push(`#${id}: ${err.message}`);
        }
      }
      licenseRegSelectedIds[key].clear();
      licenseDB.loaded = false;
      await loadLicenseBootstrapData();
      cfg.rerender();
      if (failMsgs.length) {
        showToast(`Đã yêu cầu bổ sung ${okCount}/${ids.length} ${cfg.noun} — ${failMsgs.length} dòng lỗi: ${failMsgs.join('; ')}`, okCount ? 'warning' : 'danger');
      } else {
        showToast(`Đã gửi yêu cầu bổ sung cho ${okCount} ${cfg.noun}.`, 'success');
      }
    }
    function toggleRoundExpand(kind, roundId) {
      const set = kind === 'budget' ? expandedBudgetRounds : expandedPurchaseRounds;
      if (set.has(roundId)) set.delete(roundId); else set.add(roundId);
      if (kind === 'budget') renderBudgetRoundsList(); else renderRoundsList();
    }
    function jumpToRound(kind, roundId) {
      if (!roundId) return;
      const set = kind === 'budget' ? expandedBudgetRounds : expandedPurchaseRounds;
      set.add(Number(roundId));
      (kind === 'budget' ? renderBudgetRoundsList() : renderRoundsList());
      setTimeout(() => {
        const el = document.getElementById(`${kind}RoundCard_${roundId}`);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 50);
    }
    // Chọn 1 Kỳ trong dropdown "nhảy nhanh" rồi tự đưa dropdown về rỗng ngay
    // (không giữ lại lựa chọn hiển thị) — dùng LIVE_EL vì cần đọc this.value
    // RỒI reset lại this.value ngay sau đó, không thể tách 2 bước qua data-args.
    function jumpToRoundAndReset(kind, el) {
      jumpToRound(kind, el.value);
      el.value = '';
    }

    let currentUser = null;
    // --- Tự gia hạn phiên đăng nhập khi người dùng vẫn đang thao tác ---
    // Token có hạn SESSION_TIMEOUT_MINUTES (mặc định 8h) — nếu ai đó đang làm
    // dở việc (VD nhập liệu lâu) đúng lúc token hết hạn, request tiếp theo bị
    // 401 và apiFetch() đưa thẳng về màn đăng nhập, có thể mất dữ liệu chưa
    // lưu. sessionExpiresAt (mốc mili-giây, server trả kèm mọi lần đăng
    // nhập/refresh) + lastActivityAt (cập nhật bởi initSessionAutoRefresh())
    // dùng để tự gọi POST /api/auth/refresh gia hạn thêm 1 chu kỳ TRƯỚC khi
    // hết hạn, nhưng CHỈ khi còn dấu hiệu người dùng thật sự đang thao tác —
    // rời máy lâu vẫn bị đăng xuất như cũ (không gia hạn vô thời hạn).
    let sessionExpiresAt = null;
    let lastActivityAt = Date.now();
    const SESSION_REFRESH_BEFORE_EXPIRY_MS = 15 * 60 * 1000;
    const SESSION_ACTIVITY_WINDOW_MS = 10 * 60 * 1000;
    let sessionRefreshInFlight = false;
    let currentPage = 1;
    let pageSize = 5;
    let currentFilterCard = '';
    let expandedGroups = new Set(); // các nhóm tài liệu đang mở rộng xem phiên bản cũ
    let selectedDocGroups = new Set(); // các nhóm tài liệu đang được chọn để xóa hàng loạt (chỉ admin)

    // --- PHÂN TRANG DÙNG CHUNG CHO CÁC BẢNG DANH SÁCH KHÁC (ngoài bảng Tài
    // liệu chính đã có cơ chế riêng ở trên) — mỗi bảng giữ trạng thái trang
    // hiện tại/kích cỡ trang riêng theo "key", tránh phải khai báo lại 1 bộ
    // biến + hàm cho từng bảng. Dùng chung 1 khối HTML style giống hệt
    // #paginationBox của bảng Tài liệu để đồng nhất giao diện toàn ứng dụng.
    const paginationStates = {};
    function getPaginationState(key, defaultPageSize = 20) {
      if (!paginationStates[key]) paginationStates[key] = { page: 1, pageSize: defaultPageSize };
      return paginationStates[key];
    }
    // Cắt mảng đã lọc theo đúng trang hiện tại của "key", tự kẹp lại trang nếu
    // trang hiện tại đã vượt quá tổng số trang (VD sau khi lọc còn ít dữ liệu
    // hơn, hoặc vừa xóa bớt dòng cuối cùng của trang cuối).
    function paginateSlice(key, items, defaultPageSize = 20) {
      const state = getPaginationState(key, defaultPageSize);
      const totalPages = Math.max(1, Math.ceil(items.length / state.pageSize));
      if (state.page > totalPages) state.page = totalPages;
      const start = (state.page - 1) * state.pageSize;
      return items.slice(start, start + state.pageSize);
    }
    function renderPaginationBar(barId, key, totalItems, rerenderFnName, { itemLabel = 'dòng', pageSizeOptions = [10, 20, 50] } = {}) {
      const bar = document.getElementById(barId);
      if (!bar) return;
      const state = getPaginationState(key);
      const totalPages = Math.max(1, Math.ceil(totalItems / state.pageSize));
      if (state.page > totalPages) state.page = totalPages;
      let buttons = '';
      for (let i = 1; i <= totalPages; i++) {
        buttons += `<button ${dc('paginationGoToPage', key, i, rerenderFnName)} class="px-2.5 py-1 text-xs rounded font-bold ${i === state.page ? 'bg-blue-600 text-white' : 'bg-gray-200 text-gray-700 hover:bg-gray-300'}">${i}</button>`;
      }
      bar.innerHTML = `
        <div class="flex items-center gap-2">
          <span>Hiển thị</span>
          <select ${dchg('paginationChangeSize', key, LIVE_VALUE, rerenderFnName)} class="border p-1 rounded bg-white font-semibold">
            ${pageSizeOptions.map(n => `<option value="${n}" ${n === state.pageSize ? 'selected' : ''}>${n}</option>`).join('')}
          </select>
          <span>${escapeHtml(itemLabel)} / trang.</span>
          <span class="font-semibold text-gray-600 border-l pl-2 ml-1">Tổng: ${totalItems} ${escapeHtml(itemLabel)} (Trang ${state.page}/${totalPages})</span>
        </div>
        <div class="flex items-center gap-1">${buttons}</div>
      `;
    }
    function paginationGoToPage(key, page, rerenderFnName) {
      getPaginationState(key).page = page;
      window[rerenderFnName]();
    }
    function paginationChangeSize(key, size, rerenderFnName) {
      const state = getPaginationState(key);
      state.pageSize = parseInt(size, 10);
      state.page = 1;
      window[rerenderFnName]();
    }
    // Gọi từ các ô lọc/tìm kiếm (thay vì gọi thẳng hàm render) để luôn quay về
    // trang 1 khi đổi điều kiện lọc — tránh "kẹt" ở trang giữa của tập lọc cũ.
    function resetPageAndRerender(key, rerenderFnName) {
      getPaginationState(key).page = 1;
      window[rerenderFnName]();
    }

    // --- LỚP GỌI API (xử lý lỗi 401 dùng chung: tự đưa về màn hình đăng nhập) ---
    async function apiFetch(url, options = {}) {
      // FormData (upload file thật): KHÔNG tự set Content-Type — trình duyệt
      // phải tự sinh header kèm boundary multipart, tự set cứng sẽ hỏng request.
      const isFormData = options.body instanceof FormData;
      const res = await fetch(url, {
        ...options,
        headers: isFormData ? { ...(options.headers || {}) } : { 'Content-Type': 'application/json', ...(options.headers || {}) }
      });
      let body = null;
      try { body = await res.json(); } catch (e) { /* no body */ }

      if (!res.ok) {
        if (res.status === 401) showLoginScreen();
        const err = new Error((body && body.error) || `Lỗi HTTP ${res.status}`);
        err.status = res.status;
        // Giữ nguyên toàn bộ body lỗi (không chỉ .error) — 1 số route trả thêm
        // chi tiết chẩn đoán (VD /api/system/email-config/test trả code/
        // command/response/elapsedMs) mà nơi gọi cần đọc tới, không chỉ hiện
        // đúng 1 dòng message.
        err.body = body;
        throw err;
      }
      return body;
    }

    async function loadBootstrapData() {
      const data = await apiFetch('/api/bootstrap');
      DB.depts = data.depts || [];
      DB.cats = data.cats || [];
      DB.users = data.users || [];
      DB.permissionGroups = data.permissionGroups || [];
      DB.docs = data.docs || [];
      DB.workflows = data.workflows || [];
      DB.deptWorkflows = data.deptWorkflows || {};
      DB.emailConfig = data.emailConfig || {};
      DB.systemLogs = data.systemLogs || [];
      // (LOG-04) Bootstrap chỉ tải đúng 300 dòng mới nhất — nếu vừa đúng 300,
      // rất có thể còn log cũ hơn nữa, hiện nút "Tải thêm" để gọi GET /api/logs
      // (phân trang thật ở CSDL) thay vì không có cách nào xem log cũ hơn nữa.
      hasMoreOlderLogs = DB.systemLogs.length >= 300;
      DB.maxPdfSizeMB = data.maxPdfSizeMB || 20;
      DB.ldapConfig = data.ldapConfig || {};
      // Bootstrap chỉ trả mật khẩu tài khoản dịch vụ AD dạng che (••••••••) để
      // hiển thị "đã có cấu hình" — xóa ngay trong bộ nhớ để KHÔNG BAO GIỜ vô
      // tình gửi lại chuỗi che này lên server như thể đó là mật khẩu mới (VD khi
      // lưu form đăng nhập LDAP ở trên, vốn không liên quan tới mật khẩu này).
      if (DB.ldapConfig.servicePassword) DB.ldapConfig.servicePassword = '';
      // Danh sách loại file được phép tải lên (Tài liệu / Hợp đồng & Bảo lãnh) —
      // không nhạy cảm, trả cho MỌI user để tự đặt "accept" đúng ở ô chọn file.
      DB.docUploadConfig = data.docUploadConfig || { allowedExt: ['pdf'] };
      DB.contractUploadConfig = data.contractUploadConfig || { allowedExt: [] };
      applyUploadAcceptAttrs();
      // (CONCURRENCY-01) Phiên bản hiện tại của từng bảng đồng bộ toàn snapshot
      // (users/depts/cats/workflows/deptWorkflows/emailConfig/ldapConfig) — gửi
      // lại đúng giá trị này mỗi lần đồng bộ để server phát hiện ai đó khác đã
      // ghi trước, tránh 2 người sửa gần như đồng thời ghi đè mất nhau.
      DB.syncVersions = data.syncVersions || {};
    }

    async function syncStorage(key) {
      // Tên bảng trên API (system_logs, snake_case) khác tên field trong DB
      // client (systemLogs, camelCase) — cần ánh xạ đúng, nếu không DB[key]
      // sẽ luôn là undefined và server từ chối vì "dữ liệu không phải mảng".
      const dbKey = key === 'system_logs' ? 'systemLogs' : key;
      try {
        const body = { data: DB[dbKey] };
        if (DB.syncVersions && DB.syncVersions[key] !== undefined) body.baseVersion = DB.syncVersions[key];
        const result = await apiFetch(`/api/sync/${key}`, {
          method: 'POST',
          body: JSON.stringify(body)
        });
        // Server trả version MỚI sau khi ghi thành công — cập nhật ngay để lần
        // đồng bộ kế tiếp trong cùng phiên (không cần tải lại trang) dùng đúng
        // giá trị mới nhất, tránh bị 409 oan với chính thay đổi mình vừa lưu.
        if (result && result.version !== undefined && DB.syncVersions) DB.syncVersions[key] = result.version;
        return true;
      } catch (e) {
        if (e.status === 409) {
          showToast(e.message, 'danger');
        } else {
          showToast('Lỗi đồng bộ dữ liệu: ' + e.message, 'danger');
        }
        return false;
      }
    }

    // Khôi phục phiên đăng nhập khi tải lại trang (cookie httpOnly vẫn còn hiệu lực trên server)
    async function restoreSession() {
      try {
        const data = await apiFetch('/api/auth/me');
        await enterApp(data.user, data.sessionExpiresAt);
      } catch (e) {
        // Chưa đăng nhập / phiên hết hạn -> giữ nguyên màn hình đăng nhập mặc định.
      }
    }

    // Gắn 1 lần duy nhất (init() gọi ở cuối file) — nghe các sự kiện tương tác
    // phổ biến để biết người dùng còn "sống" trên trang, không throttle nặng
    // vì chỉ ghi 1 timestamp, không render gì.
    function markSessionActivity() { lastActivityAt = Date.now(); }
    function initSessionActivityListeners() {
      ['mousedown', 'keydown', 'touchstart', 'scroll'].forEach(evt => {
        document.addEventListener(evt, markSessionActivity, { passive: true });
      });
    }
    // Kiểm tra mỗi phút: phiên sắp hết hạn (còn <= 15 phút) + người dùng có
    // thao tác gần đây (trong 10 phút) -> gọi refresh gia hạn thêm 1 chu kỳ.
    // Không thao tác gần đây (rời máy) -> để phiên tự hết hạn như cũ, tránh
    // gia hạn vô thời hạn cho tab bỏ quên không ai dùng.
    async function checkSessionRefresh() {
      if (!currentUser || !sessionExpiresAt || sessionRefreshInFlight) return;
      const now = Date.now();
      const stillActive = (now - lastActivityAt) <= SESSION_ACTIVITY_WINDOW_MS;
      const nearingExpiry = (sessionExpiresAt - now) <= SESSION_REFRESH_BEFORE_EXPIRY_MS;
      if (!stillActive || !nearingExpiry) return;
      sessionRefreshInFlight = true;
      try {
        const data = await apiFetch('/api/auth/refresh', { method: 'POST' });
        if (data && data.sessionExpiresAt) sessionExpiresAt = data.sessionExpiresAt;
      } catch (e) {
        // apiFetch() đã tự đưa về màn đăng nhập nếu 401 — không cần xử lý thêm.
      } finally {
        sessionRefreshInFlight = false;
      }
    }
    let sessionRefreshTimer = null;
    function initSessionAutoRefresh() {
      initSessionActivityListeners();
      if (sessionRefreshTimer) clearInterval(sessionRefreshTimer);
      sessionRefreshTimer = setInterval(checkSessionRefresh, 60 * 1000);
    }
    initSessionAutoRefresh();
    restoreSession();

    function escapeHtml(str) {
      if (!str) return '';
      return String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
    }

    // Dùng khi nhúng biến vào bên trong thuộc tính inline như onclick="fn('${x}')".
    // Trình duyệt giải mã HTML entity (vd &#039; -> ') TRƯỚC KHI biên dịch nội dung
    // thuộc tính thành mã JS, nên chỉ escapeHtml() là KHÔNG đủ để chặn việc thoát
    // khỏi chuỗi JS '...'. Phải thoát ký tự đặc biệt cho ngữ cảnh chuỗi JS trước,
    // rồi mới escapeHtml() cho ngữ cảnh thuộc tính HTML bên ngoài.
    function escapeJsAttr(str) {
      const jsEscaped = String(str ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r');
      return escapeHtml(jsEscaped);
    }

    // --- ĐIỀU PHỐI SỰ KIỆN (thay cho onclick=/onchange=/oninput=/onsubmit= nội
    // tuyến) ---
    // CSP không cho phép chạy JS nội tuyến (kể cả thuộc tính sự kiện onclick=...)
    // trừ khi mở 'unsafe-inline' — mở thì mất tác dụng phòng thủ. Thay vào đó:
    // mỗi phần tử tương tác mang data-evt-click/change/input/submit="tenHàm" +
    // data-args='[...]' (JSON, đã escapeHtml khi ghi ra HTML) — CHỈ 4 listener ở
    // document (1 cho mỗi loại sự kiện), dùng event delegation đọc lại đúng
    // hàm + tham số rồi gọi, giữ nguyên hành vi cũ.
    //
    // Một số handler cũ cần đọc giá trị SỐNG tại thời điểm sự kiện (this.value,
    // this.checked, event...) — KHÔNG thể tính sẵn lúc render vì lúc đó người
    // dùng chưa tương tác. Với các trường hợp này, truyền vào 1 trong các "biến
    // sống" LIVE_* bên dưới thay vì giá trị thật — data-args chỉ lưu marker JSON
    // {__live__: '...'}, bộ điều phối thay bằng giá trị thật của phần tử/sự kiện
    // NGAY TRƯỚC khi gọi hàm đích.
    const LIVE_VALUE = { __live__: 'value' };           // this.value
    const LIVE_VALUE_NUM = { __live__: 'valueNum' };    // Number(this.value)
    const LIVE_CHECKED = { __live__: 'checked' };       // this.checked
    function LIVE_CHECKED_IF(whenTrue, whenFalse) { return { __live__: 'checkedIf', t: whenTrue, f: whenFalse }; } // this.checked ? a : b
    const LIVE_EL = { __live__: 'el' };                 // this (chính phần tử)
    const LIVE_EVENT = { __live__: 'event' };            // event

    function resolveLiveArgs(args, el, e) {
      return args.map(a => {
        if (a === null || typeof a !== 'object' || !('__live__' in a)) return a;
        switch (a.__live__) {
          case 'value': return el.value;
          case 'valueNum': return Number(el.value);
          case 'checked': return el.checked;
          case 'checkedIf': return el.checked ? a.t : a.f;
          case 'el': return el;
          case 'event': return e;
          default: return a;
        }
      });
    }

    // dc/dchg/din/dsub: gọi bên trong template literal render (vd trong chuỗi
    // HTML) để sinh ra cặp thuộc tính data-evt-*="tenHàm" data-args='[...]' —
    // dùng thay cho việc viết tay onclick="tenHàm(...)". Tham số truyền vào là
    // GIÁ TRỊ THẬT (số/chuỗi/LIVE_*), không phải chuỗi mã nguồn, nên không cần
    // tự escape thủ công như escapeJsAttr() trước đây — JSON.stringify tự lo.
    function dEvt(evtType, fnName, ...args) {
      const json = JSON.stringify(args);
      return `data-evt-${evtType}="${fnName}" data-args='${escapeHtml(json)}'`;
    }
    function dc(fnName, ...args) { return dEvt('click', fnName, ...args); }
    function dchg(fnName, ...args) { return dEvt('change', fnName, ...args); }
    function din(fnName, ...args) { return dEvt('input', fnName, ...args); }
    function dsub(fnName, ...args) { return dEvt('submit', fnName, ...args); }

    // (Người chỉ xem — licenseViewer/budgetViewer/itAssetsViewer) Chặn TẤT CẢ
    // nút thao tác GHI (tạo/sửa/xóa/duyệt/từ chối/nhập Excel/đồng bộ AD...)
    // của 3 module License/Ngân sách/CNTT ngay tại điểm điều phối sự kiện
    // DUY NHẤT — thay vì phải tự bọc điều kiện ẩn rải rác ở hàng chục nút
    // trong nhiều bảng/modal khác nhau (rất dễ bỏ sót). Server đã chặn thật
    // các route ghi tương ứng bằng requireXOrAdmin (403) — chặn ở đây chỉ để
    // hiện ngay thông báo thân thiện, KHÔNG phải lớp bảo mật, không thay thế
    // middleware phía server.
    const VIEWER_BLOCKED_ACTIONS = {
      license: new Set([
        'openCompanyModal', 'openOrgUnitModal', 'openEmployeeModal', 'openSoftwareModal', 'openBatchModal',
        'openAllocByEmpModal', 'openAllocModal', 'openAutoAllocateModal', 'openBulkAllocFileModal', 'openBulkAllocateModal',
        'openBudgetRegistrationModal', 'openBudgetRoundModal', 'openRegistrationModal', 'openRoundModal',
        'openBudgetItemCatalogModal', 'openBudgetActualsModal', 'openRoundItemModal', 'openBudgetRoundItemModal',
        'openRegistrationEditModal', 'openBudgetRegistrationEditModal', 'openRoundItemSupplementModal', 'openRegistrationCorrectionModal',
        'saveBatch', 'saveCompany', 'saveEmployee', 'saveSoftware', 'saveOrgUnit', 'saveAllocByEmp', 'saveAllocation',
        'saveAutoAllocate', 'saveBulkAllocate', 'saveBudgetItemCatalog', 'saveBudgetRegistration', 'saveBudgetRound',
        'saveBudgetRoundItem', 'saveRegistration', 'saveRound', 'saveRoundItem', 'saveRegistrationEdit', 'saveRoundItemSupplement', 'saveRegistrationCorrection',
        'deleteBatch', 'deleteCompany', 'deleteOrgUnit', 'deleteEmployee', 'deleteSoftware', 'deleteRound', 'deleteRoundItem',
        'deleteBudgetRound', 'deleteBudgetRoundItem', 'deleteBudgetActual', 'deleteBudgetItemCatalog', 'addBudgetActual',
        'revokeAllocation', 'revokeSelectedForEmployee', 'bulkRevokeSelectedAllocations',
        'toggleBudgetRoundStatus', 'toggleRoundStatus',
        'importEmployeesXlsx', 'importOrgUnitsXlsx', 'syncAdAccountsNow', 'submitBulkAllocFileRequest'
      ]),
      budget2: new Set([
        'openBudget2LineModal', 'openBudget2ChildModal', 'openBudget2UsedParentModal',
        'saveBudget2Line', 'saveBudget2Child', 'saveBudget2UsedParent',
        'deleteBudget2Line', 'deleteBudget2LineFromMenu', 'bulkDeleteBudget2Lines',
        'supplementBudget2LineFromMenu',
        'submitBudget2Line', 'submitBudget2Proposal',
        'bulkSubmitBudget2Lines', 'editBudget2LineFromMenu', 'importBudget2Xlsx',
        'bulkTransferBudget2ToApproved', 'transferBudget2ToUsed'
      ]),
      itAssets: new Set([
        'openItCategoryModal', 'openItItemModal', 'saveItCategory', 'saveItItem', 'saveItReminderConfig',
        'deleteItCategory', 'deleteItItem', 'importItItemsXlsx', 'runItCheckExpiryNow'
      ]),
      // (Module Hợp đồng & Bảo lãnh) contractCreator là quyền "ghi" (tạo/upload) —
      // mirror đúng vai trò licenseManager/budgetManager ở các module khác, xem
      // moduleCanManage.contract bên dưới.
      contract: new Set([
        'openContractModal', 'openAddendumModal', 'openGuaranteeModal',
        'saveContract', 'saveAddendum', 'saveGuarantee'
      ])
    };
    // (Quyền Người duyệt — tách riêng khỏi Quản lý) Các thao tác Duyệt/Từ
    // chối/Yêu cầu bổ sung của License và Ngân sách giờ đòi hỏi
    // perms.licenseApprover/budgetApprover riêng, KHÔNG còn tự động có sẵn
    // chỉ vì có quyền Quản lý (tạo/sửa/gửi) nữa — xem server.js
    // requireLicenseApproveOrAdmin/requireBudgetApproveOrAdmin.
    const APPROVER_BLOCKED_ACTIONS = {
      license: new Set([
        'approveBudgetRegistration', 'approveBulkAllocRequest', 'approveRegistration',
        'rejectBudgetRegistration', 'rejectBulkAllocRequest', 'rejectRegistration',
        'requestRegistrationSupplement', 'requestBudgetRegistrationSupplement',
        'bulkDecideLicenseRegs', 'bulkRequestLicenseRegSupplement',
        'approveRegistrationCorrection', 'rejectRegistrationCorrection'
      ]),
      budget2: new Set([
        'approveBudget2Line', 'approveBudget2Proposal', 'rejectBudget2Line', 'rejectBudget2Proposal',
        'requestBudget2LineSupplement', 'requestBudget2ProposalSupplement',
        'bulkDecideBudget2Lines', 'bulkRequestBudget2Supplement'
      ]),
      // (Quyền "Tự phê duyệt" — contractSelfApprove) TÁCH RIÊNG khỏi
      // contractApprover/contractManager — xem ngoại lệ ở applyViewerButtonVisibility
      // và viewerWriteBlockedModule bên dưới, mirror đúng budgetSelfApprove/licenseSelfApprove.
      contract: new Set([
        'approveContract', 'rejectContract', 'approveAddendum', 'rejectAddendum', 'approveGuarantee', 'rejectGuarantee'
      ])
    };
    // (Quyền "Chuyển ngân sách theo phòng") CHỈ 2 hành động này — không tạo/
    // sửa/xóa được gì (đúng theo yêu cầu "chỉ đúng hành động Chuyển"). Phạm
    // vi đã được server kiểm tra riêng (budgetTargetInUserScope) nên mở ở
    // đây không lộ dữ liệu ngoài phòng.
    // saveBudget2Child cũng nằm trong nhóm mở lại — CHỈ vì đây là bước LƯU của
    // modal "Chuyển sang Sử dụng" đơn lẻ (transferBudget2ToUsed tự mở modal
    // này bằng lời gọi hàm thường, không qua click nên không bị chặn ở đây);
    // nút "+ Thêm mục con" thủ công vẫn bị chặn bình thường vì click thẳng
    // vào đó gọi openBudget2ChildModal — hàm KHÔNG có trong danh sách này.
    const BUDGET_DEPT_TRANSFER_ACTIONS = new Set(['bulkTransferBudget2ToApproved', 'transferBudget2ToUsed', 'saveBudget2Child']);
    // (Quyền "Gửi phê duyệt...") submitBudget2Proposal/submitBudget2Line đã
    // tách riêng theo đúng giai đoạn (Đề xuất/Phê duyệt) nên gán thẳng 1-1;
    // bulkSubmitBudget2Lines dùng CHUNG cho cả 2 giai đoạn (tham số 'key' lúc
    // gọi, không có ở đây để phân biệt) — mở cho cả 2 quyền, giai đoạn đúng/
    // sai đã được chặn lại chính xác ở từng endpoint server (requireBudgetSubmit*).
    function viewerWriteBlockedModule(fnName) {
      if (!currentUser || !currentUser.perms || currentUser.perms.admin) return null;
      const p = currentUser.perms;
      // (Quyền "Tự phê duyệt...") budgetSelfApprove/licenseSelfApprove chỉ mở
      // lại ĐÚNG hành động Duyệt tương ứng (không mở Từ chối/Yêu cầu bổ sung/
      // thao tác hàng loạt) — khớp đúng ngoại lệ đã làm ở
      // applyViewerButtonVisibility() bên dưới. THIẾU đoạn này thì nút Duyệt
      // vẫn HIỆN ra (applyViewerButtonVisibility không ẩn nó) nhưng bấm vào
      // lại bị chặn ngay ở đây (toast "chỉ có quyền xem"), vô hiệu hóa hoàn
      // toàn quyền Tự phê duyệt dù nút vẫn hiện — đã xác nhận qua kiểm thử lại.
      if (APPROVER_BLOCKED_ACTIONS.license.has(fnName)) {
        if (fnName === 'approveRegistrationCorrection' && p.licenseSelfApprove) return null;
        return p.licenseApprover ? null : 'license';
      }
      if (APPROVER_BLOCKED_ACTIONS.budget2.has(fnName)) {
        if ((fnName === 'approveBudget2Proposal' || fnName === 'approveBudget2Line') && p.budgetSelfApprove) return null;
        return p.budgetApprover ? null : 'budget2';
      }
      if (VIEWER_BLOCKED_ACTIONS.license.has(fnName) && !p.licenseManager) return 'license';
      if (VIEWER_BLOCKED_ACTIONS.budget2.has(fnName) && !p.budgetManager) {
        if (BUDGET_DEPT_TRANSFER_ACTIONS.has(fnName) && p.budgetDeptTransfer) return null;
        if (fnName === 'submitBudget2Proposal' && p.budgetSubmitProposal) return null;
        if (fnName === 'submitBudget2Line' && p.budgetSubmitApproved) return null;
        if (fnName === 'bulkSubmitBudget2Lines' && (p.budgetSubmitProposal || p.budgetSubmitApproved)) return null;
        return 'budget2';
      }
      if (VIEWER_BLOCKED_ACTIONS.itAssets.has(fnName) && !p.itAssetsManager) return 'itAssets';
      if (APPROVER_BLOCKED_ACTIONS.contract.has(fnName)) {
        if ((fnName === 'approveContract' || fnName === 'approveAddendum' || fnName === 'approveGuarantee') && p.contractSelfApprove) return null;
        return (p.contractManager || p.contractApprover) ? null : 'contract';
      }
      // Thanh lý/Chấm dứt Hợp đồng — CHỈ contractManager (không mở cho
      // Creator/Approver/SelfApprove như các hành động khác ở trên), khớp
      // đúng requireContractManagerOrAdmin() ở server.js.
      if (fnName === 'terminateContract') return p.contractManager ? null : 'contract';
      // "In" — quyền CỘNG THÊM (contractPrinter), không phải tầng thay thế
      // Xem/Tải như ghi chú gốc của module — ai có quyền này (hoặc Manager)
      // mới in trực tiếp được, không liên quan Creator/Approver/SelfApprove.
      if (fnName === 'printContractRecord') return (p.contractManager || p.contractPrinter) ? null : 'contract';
      if (VIEWER_BLOCKED_ACTIONS.contract.has(fnName) && !p.contractManager && !p.contractCreator) return 'contract';
      return null;
    }
    function dispatchDelegatedEvent(evtType, e) {
      const el = e.target.closest(`[data-evt-${evtType}]`);
      if (!el) return;
      const fnName = el.getAttribute(`data-evt-${evtType}`);
      const fn = window[fnName];
      if (typeof fn !== 'function') { console.error('Không tìm thấy hàm xử lý sự kiện:', fnName); return; }
      if (evtType === 'submit') e.preventDefault();
      if (viewerWriteBlockedModule(fnName)) {
        showToast('Bạn chỉ có quyền xem ở module này, không thể thực hiện thao tác này.', 'warning');
        return;
      }
      let args = [];
      const raw = el.getAttribute('data-args');
      if (raw) {
        try { args = JSON.parse(raw); } catch (parseErr) { console.error('data-args không hợp lệ cho', fnName, ':', raw); return; }
      }
      fn.apply(el, resolveLiveArgs(args, el, e));
    }
    document.addEventListener('click', e => dispatchDelegatedEvent('click', e));
    document.addEventListener('change', e => dispatchDelegatedEvent('change', e));
    document.addEventListener('input', e => dispatchDelegatedEvent('input', e));
    document.addEventListener('submit', e => dispatchDelegatedEvent('submit', e));

    // --- THÔNG BÁO (Toast) — thay cho alert() mặc định trình duyệt: không chặn
    // thao tác, tự ẩn sau vài giây, phân biệt rõ mức độ (thành công/lỗi/cảnh báo). ---
    function showToast(message, type = 'success') {
      const stack = document.getElementById('toastStack');
      if (!stack) return;
      const icons = { success: '✅', danger: '⛔', warning: '⚠️', info: 'ℹ️' };
      const el = document.createElement('div');
      el.className = `toast-item toast-${type}`;
      el.innerHTML = `<span>${icons[type] || 'ℹ️'}</span><span>${escapeHtml(message)}</span>`;
      stack.appendChild(el);
      setTimeout(() => {
        el.classList.add('toast-leaving');
        setTimeout(() => el.remove(), 200);
      }, 4000);
    }

    // --- MODAL XÁC NHẬN dùng chung (thay cho confirm()/prompt() mặc định) ---
    // showConfirm({title, message, danger}) -> Promise<boolean>
    // showTypedConfirm({title, message, requiredText}) -> Promise<boolean> (chỉ true khi gõ đúng requiredText)
    function showConfirm({ title = 'Xác nhận', message = '', danger = false, confirmText = 'Xác Nhận', requiredText = null }) {
      return new Promise(resolve => {
        const modal = document.getElementById('confirmModal');
        document.getElementById('confirmModalIcon').innerText = danger ? '⚠️' : 'ℹ️';
        document.getElementById('confirmModalTitle').innerText = title;
        document.getElementById('confirmModalMessage').innerText = message;
        const okBtn = document.getElementById('confirmModalOkBtn');
        const cancelBtn = document.getElementById('confirmModalCancelBtn');
        const inputBox = document.getElementById('confirmModalInputBox');
        const input = document.getElementById('confirmModalInput');

        okBtn.innerText = confirmText;
        okBtn.className = `text-white px-4 py-2 rounded text-sm font-bold ${danger ? 'bg-danger-600 hover:bg-danger-700' : 'bg-brand-600 hover:bg-brand-700'}`;

        inputBox.classList.toggle('hidden', !requiredText);
        input.value = '';
        if (requiredText) input.placeholder = `Gõ chính xác "${requiredText}" để xác nhận`;

        function cleanup(result) {
          modal.classList.add('hidden');
          okBtn.onclick = null;
          cancelBtn.onclick = null;
          input.onkeydown = null;
          resolve(result);
        }

        okBtn.onclick = () => {
          if (requiredText && input.value.trim() !== requiredText) {
            showToast(`Chưa khớp — cần gõ chính xác "${requiredText}".`, 'warning');
            return;
          }
          cleanup(true);
        };
        cancelBtn.onclick = () => cleanup(false);
        input.onkeydown = (e) => { if (e.key === 'Enter') okBtn.click(); };

        modal.classList.remove('hidden');
        if (requiredText) input.focus();
      });
    }

    // showPrompt({title, message, placeholder, required}) -> Promise<string|null>
    // Modal nhập văn bản tự do (thay cho prompt() mặc định) — trả về chuỗi đã
    // gõ khi bấm Xác Nhận, hoặc null nếu bấm Hủy.
    function showPrompt({ title = 'Nhập thông tin', message = '', placeholder = '', required = false, confirmText = 'Xác Nhận', defaultValue = '' }) {
      return new Promise(resolve => {
        const modal = document.getElementById('confirmModal');
        document.getElementById('confirmModalIcon').innerText = 'ℹ️';
        document.getElementById('confirmModalTitle').innerText = title;
        document.getElementById('confirmModalMessage').innerText = message;
        const okBtn = document.getElementById('confirmModalOkBtn');
        const cancelBtn = document.getElementById('confirmModalCancelBtn');
        const inputBox = document.getElementById('confirmModalInputBox');
        const input = document.getElementById('confirmModalInput');

        okBtn.innerText = confirmText;
        okBtn.className = 'text-white px-4 py-2 rounded text-sm font-bold bg-brand-600 hover:bg-brand-700';

        inputBox.classList.remove('hidden');
        input.value = defaultValue || '';
        input.placeholder = placeholder;

        function cleanup(result) {
          modal.classList.add('hidden');
          okBtn.onclick = null;
          cancelBtn.onclick = null;
          input.onkeydown = null;
          resolve(result);
        }

        okBtn.onclick = () => {
          const val = input.value.trim();
          if (required && !val) {
            showToast('Vui lòng nhập nội dung.', 'warning');
            return;
          }
          cleanup(val);
        };
        cancelBtn.onclick = () => cleanup(null);
        input.onkeydown = (e) => { if (e.key === 'Enter') okBtn.click(); };

        modal.classList.remove('hidden');
        input.focus();
      });
    }

    // Bộ đếm tăng dần chỉ dùng cho ID hiển thị TẠM ở danh sách local (server
    // tự sinh ID thật khi ghi vào DB, không dùng ID này) — tránh 2 dòng vừa
    // thêm cùng mili-giây bị React-key/loop trùng key khi render ngay lập tức.
    let logIdSeq = 0;
    // Ghi 1 dòng log MỚI — gửi đúng nội dung dòng đó lên server (POST /api/logs),
    // KHÔNG gửi lại toàn bộ DB.systemLogs như trước (cơ chế cũ suy luận "xoá"
    // từ so sánh mảng, phá huỷ log thật mỗi khi bảng vượt quá 300 dòng vì
    // client chỉ giữ 300 log gần nhất — xem ghi chú tại route /api/logs).
    function logSystemAction(module, actionType, description, status = 'SUCCESS', target = '') {
      const logEntry = {
        id: Date.now() * 1000 + (logIdSeq++ % 1000),
        timestamp: new Date().toLocaleString('vi-VN'),
        username: currentUser ? currentUser.username : 'system',
        fullName: currentUser ? currentUser.name : 'Hệ Thống',
        ipAddress: '127.0.0.1',
        module: module,
        actionType: actionType,
        targetObject: target,
        description: description,
        status: status
      };

      DB.systemLogs.unshift(logEntry);
      if (DB.systemLogs.length > 300) DB.systemLogs.pop();
      apiFetch('/api/logs', { method: 'POST', body: JSON.stringify({ module, actionType, description, status, targetObject: target }) }).catch(() => {});
    }

    // Trước đây hàm này chỉ console.log() giả lập rồi tự ghi log "đã gửi
    // thành công" — không hề gửi mail thật. Nay gọi API server thật
    // (POST /api/docs/:id/notify-next-approver, dùng cơ chế SMTP thật đã có
    // sẵn cho nhắc hạn CNTT) — server tự tính người duyệt kế tiếp từ trạng
    // thái tài liệu hiện tại trong CSDL, không nhận địa chỉ/nội dung tuỳ ý từ
    // client. Không chặn luồng chính nếu gửi lỗi (chỉ log cảnh báo).
    async function notifyNextApprover(docId) {
      try {
        await apiFetch(`/api/docs/${docId}/notify-next-approver`, { method: 'POST' });
      } catch (e) {
        console.warn('Lỗi khi gọi API thông báo duyệt tài liệu:', e);
      }
    }

    // --- AUTHENTICATION ---
    function toggleLoginPasswordVisibility() {
      const input = document.getElementById('txtPass');
      const btn = document.getElementById('btnTogglePass');
      const showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      btn.textContent = showing ? 'Hiện' : 'Ẩn';
    }

    function showForgotPasswordNotice() {
      // Hệ thống không có tự đặt lại mật khẩu (self-service reset) — mật khẩu
      // do Quản trị viên đặt/đổi trực tiếp trong mục Quản Lý Người Dùng.
      showToast('Vui lòng liên hệ Quản trị viên hệ thống để được cấp lại mật khẩu.', 'info');
    }

    function refreshCaptcha() {
      const img = document.getElementById('captchaImg');
      if (img) img.src = '/api/auth/captcha?t=' + Date.now();
      const captchaInput = document.getElementById('txtCaptcha');
      if (captchaInput) captchaInput.value = '';
    }

    // --- Đăng nhập vân tay/Face ID (WebAuthn/passkey) — LỐI VÀO NHANH bổ
    // sung, KHÔNG thay thế mật khẩu (nút "Đăng nhập" bằng mật khẩu/CAPTCHA ở
    // trên vẫn luôn dùng được). Chỉ hiện nút này khi: (1) trình duyệt/thiết bị
    // hỗ trợ xác thực sinh trắc học nền tảng (Touch ID/Face ID/vân tay Android),
    // VÀ (2) đã từng đăng nhập thành công trên chính trình duyệt này trước đó
    // (username lưu ở localStorage — KHÔNG gửi lên server, chỉ để tự điền lại
    // form và biết cần xin assertion cho ai). Không dùng thư viện ngoài — chỉ
    // 2 hàm chuyển đổi base64url<->ArrayBuffer là đủ để gọi thẳng WebAuthn API
    // gốc của trình duyệt (navigator.credentials).
    const WEBAUTHN_REMEMBERED_USERNAME_KEY = 'dms_remembered_username';
    function base64urlToBuffer(base64url) {
      const padding = '='.repeat((4 - (base64url.length % 4)) % 4);
      const base64 = (base64url + padding).replace(/-/g, '+').replace(/_/g, '/');
      const raw = atob(base64);
      const buffer = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) buffer[i] = raw.charCodeAt(i);
      return buffer.buffer;
    }
    function bufferToBase64url(buffer) {
      const bytes = new Uint8Array(buffer);
      let str = '';
      for (const b of bytes) str += String.fromCharCode(b);
      return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }
    function guessWebauthnDeviceLabel() {
      const ua = navigator.userAgent;
      let os = 'Thiết bị';
      if (/iPhone/.test(ua)) os = 'iPhone';
      else if (/iPad/.test(ua)) os = 'iPad';
      else if (/Android/.test(ua)) os = 'Android';
      else if (/Mac OS X/.test(ua)) os = 'Mac';
      else if (/Windows/.test(ua)) os = 'Windows';
      let browser = '';
      if (/Edg\//.test(ua)) browser = 'Edge';
      else if (/Chrome\//.test(ua)) browser = 'Chrome';
      else if (/Firefox\//.test(ua)) browser = 'Firefox';
      else if (/Safari\//.test(ua)) browser = 'Safari';
      return browser ? `${browser} trên ${os}` : os;
    }
    async function initWebauthnLoginButton() {
      const btn = document.getElementById('btnWebauthnLogin');
      if (!btn) return;
      const remembered = localStorage.getItem(WEBAUTHN_REMEMBERED_USERNAME_KEY);
      if (!remembered || !window.PublicKeyCredential || !PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable) return;
      try {
        const available = await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
        if (!available) return;
      } catch (e) { return; }
      const userInput = document.getElementById('txtUser');
      if (userInput && !userInput.value) userInput.value = remembered;
      const label = document.getElementById('webauthnLoginLabel');
      if (label) label.textContent = `Đăng nhập Vân tay/Face ID — ${remembered}`;
      btn.classList.remove('hidden');
    }
    // Tự nhớ tài khoản đã đăng nhập gần nhất (giống mẫu "Đào Phan Anh | Tài
    // khoản khác") — thay ô nhập tên đăng nhập bằng 1 chip hiển thị sẵn tên
    // tài khoản, người dùng chỉ cần gõ mật khẩu (hoặc bấm vân tay/Face ID).
    // Chỉ đổi sang tài khoản khác khi tự bấm "Tài khoản khác".
    function initRememberedAccountUI() {
      const chip = document.getElementById('rememberedAccountChip');
      const fieldWrap = document.getElementById('usernameFieldWrap');
      const userInput = document.getElementById('txtUser');
      if (!chip || !fieldWrap || !userInput) return;
      const remembered = localStorage.getItem(WEBAUTHN_REMEMBERED_USERNAME_KEY);
      if (remembered) {
        userInput.value = remembered;
        const nameEl = document.getElementById('rememberedAccountName');
        const avatarEl = document.getElementById('rememberedAccountAvatar');
        if (nameEl) nameEl.textContent = remembered;
        if (avatarEl) avatarEl.textContent = remembered.charAt(0).toUpperCase();
        chip.classList.remove('hidden');
        fieldWrap.classList.add('hidden');
      } else {
        userInput.value = '';
        chip.classList.add('hidden');
        fieldWrap.classList.remove('hidden');
      }
    }
    function switchRememberedAccount() {
      localStorage.removeItem(WEBAUTHN_REMEMBERED_USERNAME_KEY);
      const passInput = document.getElementById('txtPass');
      if (passInput) passInput.value = '';
      const webauthnBtn = document.getElementById('btnWebauthnLogin');
      if (webauthnBtn) webauthnBtn.classList.add('hidden');
      initRememberedAccountUI();
      const userInput = document.getElementById('txtUser');
      if (userInput) userInput.focus();
    }
    initRememberedAccountUI();
    initWebauthnLoginButton();

    async function loginWithWebauthn() {
      const username = (document.getElementById('txtUser').value || localStorage.getItem(WEBAUTHN_REMEMBERED_USERNAME_KEY) || '').trim();
      if (!username) return showToast('Vui lòng nhập tên đăng nhập trước.', 'warning');
      const btn = document.getElementById('btnWebauthnLogin');
      btn.disabled = true;
      try {
        const options = await apiFetch('/api/webauthn/login/options', { method: 'POST', body: JSON.stringify({ username }) });
        const publicKey = {
          ...options,
          challenge: base64urlToBuffer(options.challenge),
          allowCredentials: (options.allowCredentials || []).map(c => ({ ...c, id: base64urlToBuffer(c.id) }))
        };
        const assertion = await navigator.credentials.get({ publicKey });
        const credentialForServer = {
          id: assertion.id,
          rawId: bufferToBase64url(assertion.rawId),
          type: assertion.type,
          response: {
            clientDataJSON: bufferToBase64url(assertion.response.clientDataJSON),
            authenticatorData: bufferToBase64url(assertion.response.authenticatorData),
            signature: bufferToBase64url(assertion.response.signature),
            userHandle: assertion.response.userHandle ? bufferToBase64url(assertion.response.userHandle) : undefined
          },
          clientExtensionResults: assertion.getClientExtensionResults ? assertion.getClientExtensionResults() : {}
        };
        // Vân tay/Face ID thay thế luôn cho bước 2FA/TOTP (kể cả với Admin) —
        // xem chú thích đầy đủ ở /api/webauthn/login/verify (server.js) —
        // nên server luôn trả thẳng {user}, không còn nhánh mfaRequired/
        // mfaSetupRequired cho route này.
        const data = await apiFetch('/api/webauthn/login/verify', { method: 'POST', body: JSON.stringify({ credential: credentialForServer }) });
        localStorage.setItem(WEBAUTHN_REMEMBERED_USERNAME_KEY, username);
        await enterApp(data.user, data.sessionExpiresAt);
      } catch (e) {
        if (e && e.name === 'NotAllowedError') {
          showToast('Đã hủy hoặc không xác thực được vân tay/Face ID.', 'warning');
        } else {
          showToast(e.message || 'Không đăng nhập được bằng vân tay/Face ID, vui lòng dùng mật khẩu.', 'danger');
        }
      } finally {
        btn.disabled = false;
      }
    }

    async function registerWebauthnDevice() {
      if (!window.PublicKeyCredential) return showToast('Trình duyệt này không hỗ trợ vân tay/Face ID.', 'warning');
      try {
        const options = await apiFetch('/api/webauthn/register/options', { method: 'POST' });
        const publicKey = {
          ...options,
          challenge: base64urlToBuffer(options.challenge),
          user: { ...options.user, id: base64urlToBuffer(options.user.id) },
          excludeCredentials: (options.excludeCredentials || []).map(c => ({ ...c, id: base64urlToBuffer(c.id) }))
        };
        const credential = await navigator.credentials.create({ publicKey });
        const attestationResponse = credential.response;
        const credentialForServer = {
          id: credential.id,
          rawId: bufferToBase64url(credential.rawId),
          type: credential.type,
          response: {
            clientDataJSON: bufferToBase64url(attestationResponse.clientDataJSON),
            attestationObject: bufferToBase64url(attestationResponse.attestationObject),
            transports: attestationResponse.getTransports ? attestationResponse.getTransports() : undefined
          },
          clientExtensionResults: credential.getClientExtensionResults ? credential.getClientExtensionResults() : {}
        };
        const labelInput = document.getElementById('webauthnDeviceLabelInput');
        const deviceLabel = (labelInput && labelInput.value.trim()) || guessWebauthnDeviceLabel();
        await apiFetch('/api/webauthn/register/verify', { method: 'POST', body: JSON.stringify({ credential: credentialForServer, deviceLabel }) });
        localStorage.setItem(WEBAUTHN_REMEMBERED_USERNAME_KEY, currentUser.username);
        showToast('Đã đăng ký vân tay/Face ID cho thiết bị này.', 'success');
        if (labelInput) labelInput.value = '';
        loadWebauthnDeviceList();
      } catch (e) {
        if (e && e.name === 'NotAllowedError') {
          showToast('Đã hủy đăng ký hoặc không xác thực được.', 'warning');
        } else {
          showToast(e.message || 'Không đăng ký được vân tay/Face ID.', 'danger');
        }
      }
    }

    async function loadWebauthnDeviceList() {
      const ul = document.getElementById('webauthnDeviceList');
      if (!ul) return;
      try {
        const data = await apiFetch('/api/webauthn/credentials');
        const list = data.credentials || [];
        ul.innerHTML = list.length ? list.map(c => `
          <li class="p-2 flex justify-between items-center">
            <span>${escapeHtml(c.deviceLabel)}<span class="text-gray-400 block text-[10px]">Đăng ký ${escapeHtml(new Date(c.createdAt).toLocaleDateString('vi-VN'))}${c.lastUsedAt ? ' · dùng gần nhất ' + escapeHtml(new Date(c.lastUsedAt).toLocaleDateString('vi-VN')) : ''}</span></span>
            <button ${dc('deleteWebauthnDevice', c.id)} class="text-red-600 hover:underline font-bold">Gỡ</button>
          </li>
        `).join('') : '<li class="p-2 text-gray-400 italic">Chưa đăng ký thiết bị nào.</li>';
      } catch (e) { ul.innerHTML = '<li class="p-2 text-red-500">Không tải được danh sách.</li>'; }
    }
    async function deleteWebauthnDevice(id) {
      // Dùng showConfirm() (modal riêng của app) thay vì confirm() mặc định
      // của trình duyệt — nhất quán với phần còn lại của màn hình cá nhân
      // (đổi mật khẩu, đóng modal...) đều đã qua modal riêng này.
      const ok = await showConfirm({ title: 'Gỡ đăng ký vân tay/Face ID', message: 'Gỡ đăng ký vân tay/Face ID cho thiết bị này? Lần đăng nhập kế tiếp trên thiết bị này sẽ cần mật khẩu.', danger: true, confirmText: 'Gỡ' });
      if (!ok) return;
      try {
        await apiFetch(`/api/webauthn/credentials/${id}`, { method: 'DELETE' });
        showToast('Đã gỡ.', 'success');
        loadWebauthnDeviceList();
      } catch (e) { showToast(e.message, 'danger'); }
    }

    // --- Tab "Xác Thực 2 Lớp" trong Cá nhân hóa — chỉ hiện với tài khoản đã
    // bật 2FA (Admin, bắt buộc từ lúc đăng nhập). TOTP dùng chung 1 bí mật cho
    // mọi thiết bị nên "thêm thiết bị" chỉ là hiện lại QR hiện có để quét
    // thêm, không sinh bí mật mới — xem chú thích server.js POST
    // /api/profile/2fa/reveal.
    async function reveal2faQrForNewDevice() {
      const passwordInput = document.getElementById('pf2faRevealPassword');
      const password = passwordInput.value;
      if (!password) return showToast('Vui lòng nhập mật khẩu để xác nhận.', 'warning');
      try {
        const data = await apiFetch('/api/profile/2fa/reveal', { method: 'POST', body: JSON.stringify({ password }) });
        document.getElementById('pf2faRevealQrImg').src = data.qrDataUrl;
        document.getElementById('pf2faRevealSecretText').textContent = data.secret;
        document.getElementById('pf2faRevealResult').classList.remove('hidden');
        passwordInput.value = '';
        showToast('Đã hiện mã QR — quét ngay trên thiết bị mới.', 'success');
      } catch (e) {
        showToast(e.message || 'Không xác nhận được mật khẩu.', 'danger');
      }
    }

    async function disableOwnTotp() {
      const passwordInput = document.getElementById('pf2faDisablePassword');
      const password = passwordInput.value;
      if (!password) return showToast('Vui lòng nhập mật khẩu để xác nhận.', 'warning');
      const ok = await showConfirm({
        title: 'Gỡ xác thực hai lớp',
        message: 'Gỡ xác thực hai lớp (TOTP) của chính bạn? Bạn sẽ bị đăng xuất ngay và phải thiết lập lại từ đầu ở lần đăng nhập kế tiếp.',
        danger: true,
        confirmText: 'Gỡ'
      });
      if (!ok) return;
      try {
        await apiFetch('/api/profile/2fa/disable', { method: 'POST', body: JSON.stringify({ password }) });
        showToast('Đã gỡ xác thực hai lớp — đang đăng xuất...', 'success');
        closeProfileModal();
        await logout();
      } catch (e) {
        showToast(e.message || 'Không gỡ được xác thực hai lớp.', 'danger');
      }
    }

    async function login(e) {
      if (e) e.preventDefault();
      const u = document.getElementById('txtUser').value.trim();
      const p = document.getElementById('txtPass').value.trim();
      const captcha = document.getElementById('txtCaptcha').value.trim();

      if (!u || !p) return showToast('Vui lòng nhập đầy đủ tên đăng nhập và mật khẩu!', 'warning');
      if (!captcha) return showToast('Vui lòng nhập mã xác nhận!', 'warning');

      const submitBtn = document.getElementById('btnLoginSubmit');
      const spinner = document.getElementById('loginSpinner');
      const submitText = document.getElementById('loginSubmitText');
      submitBtn.disabled = true;
      spinner.classList.remove('hidden');
      submitText.textContent = 'Đang đăng nhập...';

      try {
        const data = await apiFetch('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ username: u, password: p, captcha })
        });
        localStorage.setItem(WEBAUTHN_REMEMBERED_USERNAME_KEY, u);
        // Mật khẩu đã đúng — với tài khoản Admin, chưa có phiên đăng nhập thật
        // ngay, phải qua thêm bước xác thực hai yếu tố (đã bật) hoặc bắt buộc
        // đăng ký ngay (chưa bật) trước khi enterApp().
        if (data.mfaRequired) { showMfaVerifyView(data.username); return; }
        if (data.mfaSetupRequired) { showMfaSetupView(data.username, data.secret, data.qrDataUrl); return; }
        await enterApp(data.user, data.sessionExpiresAt);
      } catch (e) {
        // Khi chip "tài khoản được nhớ" đang hiện (ô nhập username bị ẩn),
        // người dùng có thể không để ý là mật khẩu vừa gõ đang được kiểm tra
        // cho tài khoản CŨ (vd: định đăng nhập admin nhưng chip vẫn đang là
        // tài khoản khác) — nhắc rõ đang thử tài khoản nào + cách đổi, để
        // tránh gõ sai mật khẩu liên tục làm khóa tạm nhầm tài khoản.
        const chipEl = document.getElementById('rememberedAccountChip');
        const chipShowing = !!chipEl && !chipEl.classList.contains('hidden');
        const baseMsg = e.message || 'Tài khoản hoặc mật khẩu không chính xác!';
        showToast(chipShowing ? `${baseMsg} (đang thử tài khoản "${u}" — không phải tài khoản của bạn? bấm "Tài khoản khác")` : baseMsg, 'danger');
        refreshCaptcha();
      } finally {
        submitBtn.disabled = false;
        spinner.classList.add('hidden');
        submitText.textContent = 'Đăng nhập';
      }
    }

    async function enterApp(user, sessionExpiresAtParam) {
      currentUser = user;
      sessionExpiresAt = sessionExpiresAtParam || null;
      lastActivityAt = Date.now();
      await loadBootstrapData();
      // Đăng nhập thành công/thất bại giờ do server tự ghi log (writeAuditLog),
      // không cần client gửi log riêng nữa — tránh trùng lặp và đảm bảo luôn
      // ghi được kể cả khi có ai gọi thẳng API mà không qua giao diện.

      document.getElementById('loginSection').classList.add('hidden');
      document.getElementById('appShell').classList.remove('!hidden');
      document.getElementById('userHeader').classList.remove('hidden');
      document.getElementById('userInfo').innerText = `${user.name} (${user.dept})`;
      document.getElementById('userPhoneInfo').innerText = `📞 ${user.phone || 'Chưa có SĐT'} | ✉️ ${user.email || 'Chưa có Email'}`;

      const canManageLicense = !!(user.perms.admin || user.perms.licenseManager);
      const canManageBudget2 = !!(user.perms.admin || user.perms.budgetManager);
      const canManageItAssets = !!(user.perms.admin || user.perms.itAssetsManager);
      // (Quyền Chỉ xem) licenseViewer/budgetViewer/itAssetsViewer mở được tab
      // và xem toàn bộ dữ liệu module như Quản lý, nhưng KHÔNG có quyền
      // tạo/sửa/xóa/duyệt gì — các nút thao tác ghi tự ẩn bên trong từng
      // module (xem canWriteLicense/canWriteBudget2/canWriteItAssets).
      // (Quyền Người duyệt) licenseApprover/budgetApprover tách hẳn khỏi
      // Quản lý — cũng mở được tab để xem hồ sơ cần duyệt, nhưng chỉ có nút
      // Duyệt/Từ chối/Bổ sung, KHÔNG có nút tạo/sửa/gửi/nhập (canWriteXxx
      // vẫn kiểm theo Manager riêng, xem canDecideLicense/canDecideBudget2).
      const canViewLicense = canManageLicense || !!user.perms.licenseViewer || !!user.perms.licenseApprover || !!user.perms.licenseSelfApprove;
      // (3 quyền "...theo phòng") budgetDeptTransfer/budgetDeptViewer/
      // budgetDeptReportViewer mở được tab Ngân sách nhưng KHÔNG xem được mọi
      // dữ liệu như Viewer/Approver — chỉ đúng phạm vi + đúng nhóm sub-tab
      // của quyền đó (xem applyBudgetDeptScopeUI() bên dưới, chạy ngay sau).
      const canViewBudget2 = canManageBudget2 || !!user.perms.budgetViewer || !!user.perms.budgetApprover
        || !!user.perms.budgetDeptTransfer || !!user.perms.budgetDeptViewer || !!user.perms.budgetDeptReportViewer
        || !!user.perms.budgetSubmitProposal || !!user.perms.budgetSubmitApproved || !!user.perms.budgetSelfApprove;
      const canViewItAssets = canManageItAssets || !!user.perms.itAssetsViewer;
      document.getElementById('btnAdminTab').classList.toggle('hidden', !user.perms.admin);
      document.getElementById('btnLicenseTab').classList.toggle('hidden', !canViewLicense);
      document.getElementById('btnReportsTab').classList.toggle('hidden', !user.perms.admin);
      document.getElementById('btnItAssetsTab').classList.toggle('hidden', !canViewItAssets);
      document.getElementById('btnBudget2Tab').classList.toggle('hidden', !canViewBudget2);
      document.getElementById('btnContractTab').classList.toggle('hidden', !canViewContractModule(user.perms));
      const btnCtrRelatedUnits = document.getElementById('btnContractSubRelatedUnits');
      if (btnCtrRelatedUnits) btnCtrRelatedUnits.classList.toggle('hidden', !(user.perms.admin || user.perms.contractRelatedUnitManager));
      document.getElementById('btnDocTab').classList.remove('hidden');
      document.getElementById('btnHomeTab').classList.remove('hidden');

      const hasPortalScope = !canViewLicense && !!user.perms.licenseScopeType;
      document.getElementById('btnLicensePortalTab').classList.toggle('hidden', !hasPortalScope);

      applyViewerButtonVisibility(user);
      applyBudgetDeptScopeUI(user);
      populateDropdowns();
      switchTab('home');
    }

    // (Người chỉ xem) Ẩn hẳn các nút thao tác ghi TĨNH (nằm cố định trong
    // index.html, không render lại theo dữ liệu — "+ Thêm...", "Nhập Excel",
    // "Đồng bộ ngay"...) khỏi giao diện của người chỉ có quyền Viewer (không
    // phải Manager/Admin) cho từng module — chỉ cần chạy 1 lần lúc đăng nhập.
    // Các nút THEO DÒNG dữ liệu (Sửa/Xóa từng dòng trong bảng...) render lại
    // liên tục nên không lọc được ở đây; những nút đó vẫn có thể hiện ra
    // nhưng bấm vào sẽ bị chặn ngay (xem viewerWriteBlockedModule trong
    // dispatchDelegatedEvent) — an toàn dữ liệu vẫn được đảm bảo vì server
    // luôn từ chối (403) mọi request ghi từ Viewer, chỉ là chưa ẩn được 100%
    // nút trên giao diện.
    function applyViewerButtonVisibility(user) {
      if (!user || !user.perms || user.perms.admin) return;
      const p = user.perms;
      const moduleCanManage = { license: !!p.licenseManager, budget2: !!p.budgetManager, itAssets: !!p.itAssetsManager, contract: !!(p.contractManager || p.contractCreator) };
      Object.keys(VIEWER_BLOCKED_ACTIONS).forEach(mod => {
        if (moduleCanManage[mod]) return;
        VIEWER_BLOCKED_ACTIONS[mod].forEach(fnName => {
          // (Quyền "Chuyển ngân sách theo phòng") saveBudget2Child là nút "Lưu"
          // TĨNH bên trong modal Chuyển sang Sử dụng đơn lẻ — nếu ẩn cùng các
          // nút ghi khác ở đây (chỉ chạy 1 lần lúc đăng nhập), người có
          // budgetDeptTransfer sẽ KHÔNG BAO GIỜ bấm "Lưu" được trong modal đó
          // nữa dù viewerWriteBlockedModule() đã mở lại quyền click. Giữ nguyên
          // hiển thị cho đúng nhóm quyền này.
          if (mod === 'budget2' && p.budgetDeptTransfer && BUDGET_DEPT_TRANSFER_ACTIONS.has(fnName)) return;
          document.querySelectorAll(`[data-evt-click="${fnName}"], [data-evt-change="${fnName}"]`).forEach(el => el.classList.add('hidden'));
        });
      });
      const moduleCanApprove = { license: !!p.licenseApprover, budget2: !!p.budgetApprover, contract: !!(p.contractManager || p.contractApprover) };
      Object.keys(APPROVER_BLOCKED_ACTIONS).forEach(mod => {
        if (moduleCanApprove[mod]) return;
        APPROVER_BLOCKED_ACTIONS[mod].forEach(fnName => {
          // (Quyền "Tự phê duyệt ngân sách" — budgetSelfApprove) Chỉ mở lại
          // ĐÚNG 2 hành động Duyệt (không mở Từ chối/Yêu cầu bổ sung/thao tác
          // hàng loạt) — nút Duyệt vẫn chỉ thực sự RENDER trên đúng dòng do
          // chính người này tạo (xem canSelfApprove trong
          // renderBudget2ProposedTable/renderBudget2ApprovedTable), ẩn
          // blanket ở đây chỉ chặn các hành động còn lại.
          if (mod === 'budget2' && p.budgetSelfApprove && (fnName === 'approveBudget2Proposal' || fnName === 'approveBudget2Line')) return;
          // (Quyền "Tự phê duyệt đính chính License" — licenseSelfApprove) Mirror
          // y hệt budgetSelfApprove ở trên — chỉ mở lại đúng hành động Duyệt
          // đính chính, nút vẫn chỉ render trên đúng đính chính do chính người
          // này đề xuất (xem canSelfApproveCorrection trong renderAdminRegistrationsTable).
          if (mod === 'license' && p.licenseSelfApprove && fnName === 'approveRegistrationCorrection') return;
          // (Quyền "Tự phê duyệt" — contractSelfApprove) Chỉ mở lại đúng 3 hành
          // động Duyệt (không mở Từ chối) — nút vẫn chỉ render trên đúng dòng
          // do chính người này tạo (xem canApproveContractItem trong app.js).
          if (mod === 'contract' && p.contractSelfApprove && (fnName === 'approveContract' || fnName === 'approveAddendum' || fnName === 'approveGuarantee')) return;
          document.querySelectorAll(`[data-evt-click="${fnName}"], [data-evt-change="${fnName}"]`).forEach(el => el.classList.add('hidden'));
        });
      });
    }

    // (5 quyền "...theo phòng"/"Gửi phê duyệt...") Ẩn/hiện đúng sub-tab Ngân
    // sách theo quyền — KHÔNG áp dụng nếu user đã có 1 trong 4 quyền rộng hơn
    // (Admin/budgetManager/budgetViewer/budgetApprover), vì họ vẫn thấy đủ
    // mọi sub-tab như trước, không giới hạn gì thêm.
    // - budgetDeptTransfer/budgetDeptViewer: thấy cả 3 tab dữ liệu thô (Đề
    //   xuất/Phê duyệt/Sử dụng), KHÔNG thấy tab Báo cáo.
    // - budgetDeptReportViewer: CHỈ thấy tab Báo cáo, ẩn hẳn 3 tab dữ liệu thô.
    // - budgetSubmitProposal: CHỈ thấy tab Đề xuất (để chọn dòng Nháp gửi
    //   phê duyệt); budgetSubmitApproved: CHỈ thấy tab Phê duyệt — 2 quyền
    //   độc lập, không kéo theo thấy tab Sử dụng/Báo cáo. Dữ liệu bên trong
    //   đã tự giới hạn đúng Phạm vi Ngân sách của họ (server — getUserBudgetScope).
    // Nút ghi (Thêm/Sửa/Xóa/Duyệt...) trong 3 tab dữ liệu đã tự ẩn theo
    // applyViewerButtonVisibility() (không phải budgetManager); riêng 2 nút
    // "Chuyển sang Phê duyệt/Sử dụng" (budgetDeptTransfer) và "Gửi phê duyệt"
    // (budgetSubmitProposal/budgetSubmitApproved) được mở lại ở
    // viewerWriteBlockedModule() bên dưới.
    function applyBudgetDeptScopeUI(user) {
      if (!user || !user.perms) return;
      const p = user.perms;
      if (p.admin || p.budgetManager || p.budgetViewer || p.budgetApprover) return;
      const showData = !!(p.budgetDeptTransfer || p.budgetDeptViewer);
      const showReports = !!p.budgetDeptReportViewer;
      const showPropose = showData || !!p.budgetSubmitProposal;
      const showApproved = showData || !!p.budgetSubmitApproved;
      const toggle = (id, show) => { const el = document.getElementById(id); if (el) el.classList.toggle('hidden', !show); };
      toggle('btnBudget2SubPropose', showPropose);
      toggle('btnBudget2SubApproved', showApproved);
      toggle('btnBudget2SubUsed', showData);
      const reportsBtn = document.getElementById('btnBudget2SubReports');
      if (reportsBtn) reportsBtn.classList.toggle('hidden', !showReports);
    }
    // Tab mặc định khi vào module Ngân sách — chọn đúng tab đầu tiên user
    // thực sự thấy được (xem applyBudgetDeptScopeUI), tránh mở nhầm 1 tab
    // đang bị ẩn (trắng màn hình). VD chỉ có budgetSubmitApproved (không có
    // budgetSubmitProposal) phải mở thẳng "approved", không phải "propose".
    function budget2DefaultSubTab(perms) {
      const hasBroader = perms.admin || perms.budgetManager || perms.budgetViewer || perms.budgetApprover;
      if (hasBroader) return 'propose';
      const showData = perms.budgetDeptTransfer || perms.budgetDeptViewer;
      if (showData || perms.budgetSubmitProposal) return 'propose';
      if (perms.budgetSubmitApproved) return 'approved';
      return 'reports';
    }

    function showLoginScreen() {
      currentUser = null;
      sessionExpiresAt = null;
      document.getElementById('loginSection').classList.remove('hidden');
      document.getElementById('appShell').classList.add('!hidden');
      document.getElementById('homeSection').classList.add('hidden');
      document.getElementById('docSection').classList.add('hidden');
      document.getElementById('adminSection').classList.add('hidden');
      document.getElementById('licenseSection').classList.add('hidden');
      document.getElementById('licensePortalSection').classList.add('hidden');
      document.getElementById('itAssetsSection').classList.add('hidden');
      document.getElementById('budget2Section').classList.add('hidden');
      document.getElementById('userHeader').classList.add('hidden');
      document.getElementById('mfaSection').classList.add('hidden');
      document.getElementById('loginFormView').classList.remove('hidden');
      initRememberedAccountUI();
      initWebauthnLoginButton();
    }

    // --- Xác thực hai yếu tố (2FA/TOTP) khi đăng nhập — chỉ áp dụng Admin.
    // Xem chú thích luồng đầy đủ ở server.js (POST /api/auth/login và 2 route
    // /api/auth/2fa/verify, /api/auth/2fa/setup/verify).
    function showMfaVerifyView(username) {
      document.getElementById('loginFormView').classList.add('hidden');
      document.getElementById('mfaSection').classList.remove('hidden');
      document.getElementById('mfaVerifyView').classList.remove('hidden');
      document.getElementById('mfaSetupView').classList.add('hidden');
      document.getElementById('mfaVerifyUsername').textContent = username;
      const input = document.getElementById('txtMfaCode');
      input.value = '';
      setTimeout(() => input.focus(), 50);
    }
    function showMfaSetupView(username, secret, qrDataUrl) {
      document.getElementById('loginFormView').classList.add('hidden');
      document.getElementById('mfaSection').classList.remove('hidden');
      document.getElementById('mfaSetupView').classList.remove('hidden');
      document.getElementById('mfaVerifyView').classList.add('hidden');
      document.getElementById('mfaSetupQr').src = qrDataUrl;
      document.getElementById('mfaSetupSecret').textContent = secret;
      const input = document.getElementById('txtMfaSetupCode');
      input.value = '';
      setTimeout(() => input.focus(), 50);
    }
    // Không gọi API nào — token tạm dms_mfa (httpOnly) chỉ sống 5 phút rồi tự
    // hết hạn; nếu đang ở bước "đăng ký" (chưa lưu DB), bí mật TOTP coi như bị
    // hủy hoàn toàn khi quay lại (không có gì cần dọn ở server).
    function cancelMfaFlow() {
      document.getElementById('mfaSection').classList.add('hidden');
      document.getElementById('loginFormView').classList.remove('hidden');
      document.getElementById('txtPass').value = '';
      document.getElementById('txtPass').focus();
      refreshCaptcha();
    }
    async function submitMfaVerify(e) {
      if (e) e.preventDefault();
      const code = document.getElementById('txtMfaCode').value.trim();
      if (!code) return showToast('Vui lòng nhập mã xác thực.', 'warning');
      const btn = document.getElementById('btnMfaVerifySubmit');
      btn.disabled = true;
      try {
        const data = await apiFetch('/api/auth/2fa/verify', { method: 'POST', body: JSON.stringify({ code }) });
        document.getElementById('mfaSection').classList.add('hidden');
        await enterApp(data.user, data.sessionExpiresAt);
      } catch (err) {
        showToast(err.message || 'Mã xác thực không đúng.', 'danger');
        const input = document.getElementById('txtMfaCode');
        input.value = '';
        input.focus();
      } finally {
        btn.disabled = false;
      }
    }
    async function submitMfaSetupVerify(e) {
      if (e) e.preventDefault();
      const code = document.getElementById('txtMfaSetupCode').value.trim();
      if (!code) return showToast('Vui lòng nhập mã xác thực.', 'warning');
      const btn = document.getElementById('btnMfaSetupSubmit');
      btn.disabled = true;
      try {
        const data = await apiFetch('/api/auth/2fa/setup/verify', { method: 'POST', body: JSON.stringify({ code }) });
        document.getElementById('mfaSection').classList.add('hidden');
        showToast('Đã bật xác thực hai yếu tố thành công!', 'success');
        await enterApp(data.user, data.sessionExpiresAt);
      } catch (err) {
        showToast(err.message || 'Mã xác thực không đúng.', 'danger');
        const input = document.getElementById('txtMfaSetupCode');
        input.value = '';
        input.focus();
      } finally {
        btn.disabled = false;
      }
    }

    async function logout() {
      try { await apiFetch('/api/auth/logout', { method: 'POST' }); } catch (e) { /* ignore */ }
      showLoginScreen();
      document.getElementById('txtPass').value = '';
    }

    // --- Menu kéo (drawer) cho di động — #appSidebar dưới md là 1 drawer cố
    // định trượt vào/ra bằng translate-x (xem index.html), từ md trở lên luôn
    // hiện như cột tĩnh cũ nên các hàm này chỉ có tác dụng quan sát được dưới md. ---
    function openSidebarDrawer() {
      document.getElementById('appSidebar').classList.remove('-translate-x-full');
      document.getElementById('sidebarBackdrop').classList.remove('hidden');
    }
    function closeSidebarDrawer() {
      document.getElementById('appSidebar').classList.add('-translate-x-full');
      document.getElementById('sidebarBackdrop').classList.add('hidden');
    }
    window.addEventListener('keydown', e => { if (e.key === 'Escape') closeSidebarDrawer(); });
    window.addEventListener('resize', () => { if (window.innerWidth >= 768) closeSidebarDrawer(); });

    // --- SUB TAB DÙNG CHUNG ---
    // Gom các khối vốn xếp chồng dọc trong 1 màn hình thành tab ngang. Khai báo
    // hoàn toàn ở HTML: thanh tab [data-subtab-bar="nhóm"] chứa các nút
    // [data-subtab="tên"], khối nội dung mang data-subtab-panel="nhóm:tên" (1
    // khối thuộc nhiều tab thì liệt kê cách nhau bằng dấu cách).
    // Ẩn bằng class RIÊNG 'subtab-off' (không dùng 'hidden') vì nhiều khối đã
    // có logic ẩn/hiện theo quyền qua 'hidden' — 2 cơ chế không được ghi đè nhau.
    function switchSubTab(group, name) {
      document.querySelectorAll(`[data-subtab-bar="${group}"] [data-subtab]`).forEach(btn => {
        const on = btn.dataset.subtab === name;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-pressed', String(on));
      });
      document.querySelectorAll(`[data-subtab-panel*="${group}:"]`).forEach(panel => {
        panel.classList.toggle('subtab-off', !panel.dataset.subtabPanel.split(' ').includes(`${group}:${name}`));
      });
    }
    function activeSubTab(group) {
      const btn = document.querySelector(`[data-subtab-bar="${group}"] [data-subtab].active`);
      return btn ? btn.dataset.subtab : null;
    }
    // Số trên nhãn tab (VD số yêu cầu chờ duyệt) — nội dung nằm sau tab đang
    // ẩn nên phải báo ra ngoài nhãn, nếu không người duyệt dễ bỏ sót.
    function setSubTabBadge(id, count) {
      const el = document.getElementById(id);
      if (!el) return;
      el.textContent = count;
      el.classList.toggle('hidden', !count);
    }
    // Tab có data-subtab-count: hiện số ô đang tick bên trong — để thấy ngay
    // quyền đang bật ở các tab không mở.
    function refreshSubTabCounts() {
      document.querySelectorAll('[data-subtab-count]').forEach(btn => {
        const key = `${btn.closest('[data-subtab-bar]').dataset.subtabBar}:${btn.dataset.subtab}`;
        const count = document.querySelectorAll(`[data-subtab-panel~="${key}"] input[type="checkbox"]:checked`).length;
        btn.dataset.count = count || '';
      });
    }
    document.querySelectorAll('[data-subtab-bar]').forEach(bar => switchSubTab(bar.dataset.subtabBar, bar.querySelector('[data-subtab]').dataset.subtab));
    document.addEventListener('change', e => { if (e.target.closest('[data-subtab-panel^="userPerms:"], [data-subtab-panel^="groupPerms:"]')) refreshSubTabCounts(); });

    function switchTab(tabName) {
      closeSidebarDrawer();
      if (!currentUser) return logout();

      document.getElementById('homeSection').classList.toggle('hidden', tabName !== 'home');
      document.getElementById('docSection').classList.toggle('hidden', tabName !== 'doc');
      document.getElementById('adminSection').classList.toggle('hidden', tabName !== 'admin');
      document.getElementById('licenseSection').classList.toggle('hidden', tabName !== 'license');
      document.getElementById('licensePortalSection').classList.toggle('hidden', tabName !== 'licensePortal');
      document.getElementById('reportsSection').classList.toggle('hidden', tabName !== 'reports');
      document.getElementById('itAssetsSection').classList.toggle('hidden', tabName !== 'itAssets');
      document.getElementById('budget2Section').classList.toggle('hidden', tabName !== 'budget2');
      document.getElementById('contractSection').classList.toggle('hidden', tabName !== 'contract');

      document.getElementById('btnHomeTab').classList.toggle('active', tabName === 'home');
      document.getElementById('btnDocTab').classList.toggle('active', tabName === 'doc');
      document.getElementById('btnLicenseTab').classList.toggle('active', tabName === 'license');
      document.getElementById('btnLicensePortalTab').classList.toggle('active', tabName === 'licensePortal');
      document.getElementById('btnReportsTab').classList.toggle('active', tabName === 'reports');
      document.getElementById('btnItAssetsTab').classList.toggle('active', tabName === 'itAssets');
      document.getElementById('btnBudget2Tab').classList.toggle('active', tabName === 'budget2');
      document.getElementById('btnContractTab').classList.toggle('active', tabName === 'contract');
      document.getElementById('btnAdminTab').classList.toggle('active', tabName === 'admin');

      if (tabName === 'home') { renderHomeDashboard(); }
      if (tabName === 'doc') { renderDocs(); updateUploadDeptDropdown(); }
      if (tabName === 'admin' && currentUser.perms.admin) { switchAdminSubTab('users'); }
      if (tabName === 'license' && (currentUser.perms.admin || currentUser.perms.licenseManager || currentUser.perms.licenseViewer || currentUser.perms.licenseApprover)) { switchLicenseSubTab('emp'); }
      if (tabName === 'reports' && currentUser.perms.admin) { switchReportsSubsystem('doc'); }
      if (tabName === 'licensePortal' && !currentUser.perms.admin && currentUser.perms.licenseScopeType) { switchPortalSubTab('budget'); }
      if (tabName === 'itAssets' && (currentUser.perms.admin || currentUser.perms.itAssetsManager || currentUser.perms.itAssetsViewer)) { switchItAssetsSubTab('items'); }
      if (tabName === 'budget2' && (currentUser.perms.admin || currentUser.perms.budgetManager || currentUser.perms.budgetViewer || currentUser.perms.budgetApprover
          || currentUser.perms.budgetDeptTransfer || currentUser.perms.budgetDeptViewer || currentUser.perms.budgetDeptReportViewer
          || currentUser.perms.budgetSubmitProposal || currentUser.perms.budgetSubmitApproved)) {
        switchBudget2SubTab(budget2DefaultSubTab(currentUser.perms));
      }
      if (tabName === 'contract' && canViewContractModule(currentUser.perms)) {
        loadContractBootstrapData().then(() => switchContractSubTab('contracts'));
      }
    }

    // --- Trang chủ: tổng quan các việc đang chờ xử lý, tuỳ theo quyền của
    // từng tài khoản (Admin thấy đủ 4 thẻ; tài khoản thường chỉ thấy thẻ Tài
    // liệu chờ duyệt — vì các module còn lại đều yêu cầu quyền Admin). ---
    async function renderHomeDashboard() {
      if (!currentUser) return;
      const isAdmin = !!currentUser.perms.admin;
      const canManageLicense = !!(currentUser.perms.admin || currentUser.perms.licenseManager || currentUser.perms.licenseViewer || currentUser.perms.licenseApprover);
      const canManageItAssets = !!(currentUser.perms.admin || currentUser.perms.itAssetsManager || currentUser.perms.itAssetsViewer);
      // Dữ liệu License/CNTT chỉ tải khi cần (lazy-load như các module khác) —
      // Trang chủ là màn hình đầu tiên sau đăng nhập nên phải chủ động tải
      // trước khi đếm, nếu không sẽ luôn hiện 0 cho tới khi Admin tự vào module đó.
      // (Người chỉ xem cũng thấy số liệu Trang chủ như Quản lý — không có thao
      // tác ghi nào ở đây.)
      const loadPromises = [];
      if (canManageLicense) loadPromises.push(loadLicenseBootstrapData());
      if (canManageItAssets) loadPromises.push(loadItAssetsBootstrapData());
      if (loadPromises.length) await Promise.all(loadPromises);

      // Tài liệu chờ duyệt: đúng những tài liệu NGƯỜI DÙNG HIỆN TẠI có quyền
      // duyệt (không phải tổng toàn hệ thống) — tính theo phiên bản mới nhất
      // của mỗi tài liệu, dùng lại đúng canUserApproveDoc() đã có ở module Tài liệu.
      const groupMap = new Map();
      DB.docs.forEach(d => {
        const gid = String(d.docGroupId || d.id);
        if (!groupMap.has(gid)) groupMap.set(gid, []);
        groupMap.get(gid).push(d);
      });
      const latestDocs = [];
      groupMap.forEach(arr => {
        arr.sort((a, b) => (b.versionNo || 1) - (a.versionNo || 1));
        latestDocs.push(arr[0]);
      });
      const pendingDocsForMe = latestDocs.filter(d => canUserApproveDoc(currentUser, d));

      // 3 module chính của toàn hệ thống — luôn hiện Tài liệu (mọi tài khoản
      // đều có), License/CNTT chỉ hiện đúng theo quyền y hệt sidebar (xem
      // showApp()) để không dẫn người dùng vào module họ không có quyền.
      const moduleCards = [{
        label: 'Quản lý Tài liệu', desc: 'Soạn thảo, phê duyệt, lưu trữ văn bản/hợp đồng.',
        statValue: latestDocs.length, statLabel: 'tài liệu', icon: '📂', accent: 'blue',
        action: () => switchTab('doc')
      }];
      if (canManageLicense) {
        moduleCards.push({
          label: 'Quản lý Bản quyền', desc: 'Phần mềm, kỳ mua, cấp phát license theo nhân viên.',
          statValue: (licenseDB.softwareCatalog || []).length, statLabel: 'phần mềm', icon: '🔑', accent: 'amber',
          action: () => switchTab('license')
        });
      }
      if (canManageItAssets) {
        moduleCards.push({
          label: 'Dịch vụ CNTT', desc: 'Theo dõi hạn dịch vụ/bản quyền, nhắc hạn tự động.',
          statValue: (itAssetsDB.items || []).filter(i => i.active).length, statLabel: 'đầu mục', icon: '🖥️', accent: 'teal',
          action: () => switchTab('itAssets')
        });
      }
      window.__homeModuleCardActions = moduleCards.map(c => c.action);
      window.invokeHomeModuleCardAction = function (idx) {
        const f = window.__homeModuleCardActions[idx];
        if (typeof f === 'function') f();
      };
      const moduleAccentClasses = {
        blue: { bg: 'bg-blue-50', ring: 'border-blue-200', icon: 'bg-blue-100 text-blue-600', stat: 'text-blue-700' },
        amber: { bg: 'bg-amber-50', ring: 'border-amber-200', icon: 'bg-amber-100 text-amber-600', stat: 'text-amber-700' },
        teal: { bg: 'bg-teal-50', ring: 'border-teal-200', icon: 'bg-teal-100 text-teal-600', stat: 'text-teal-700' }
      };

      const cards = [{
        label: 'Tài liệu chờ duyệt', value: pendingDocsForMe.length, icon: '📂',
        tone: pendingDocsForMe.length ? 'amber' : 'brand',
        action: () => { switchTab('doc'); filterByCard('PENDING'); }
      }];

      if (canManageLicense) {
        const pendingPurchaseRegs = (licenseDB.purchaseRegistrations || []).filter(r => r.status === 'PENDING').length;
        cards.push({
          label: 'Đăng ký mua bản quyền chờ duyệt', value: pendingPurchaseRegs, icon: '🔑',
          tone: pendingPurchaseRegs ? 'amber' : 'brand',
          action: () => { switchTab('license'); switchLicenseSubTab('rounds'); }
        });
        const pendingBudgetRegs = (licenseDB.budgetRegistrations || []).filter(r => r.status === 'PENDING').length;
        cards.push({
          label: 'Dự trù ngân sách chờ duyệt', value: pendingBudgetRegs, icon: '💰',
          tone: pendingBudgetRegs ? 'amber' : 'brand',
          action: () => { switchTab('license'); switchLicenseSubTab('budget'); }
        });
        const pendingBulkAllocRequests = (licenseDB.bulkAllocationRequests || []).filter(r => r.status === 'PENDING').length;
        cards.push({
          label: 'Yêu cầu cấp phát hàng loạt chờ duyệt', value: pendingBulkAllocRequests, icon: '📦',
          tone: pendingBulkAllocRequests ? 'amber' : 'brand',
          action: () => { switchTab('license'); switchLicenseSubTab('alloc'); }
        });
      }
      if (canManageItAssets) {
        const itNeedsAttention = (itAssetsDB.items || []).filter(i => i.active && itItemStatusCode(i) !== 'OK').length;
        cards.push({
          label: 'Đầu mục CNTT sắp / đã hết hạn', value: itNeedsAttention, icon: '🖥️',
          tone: itNeedsAttention ? 'danger' : 'brand',
          action: () => { switchTab('itAssets'); }
        });
      }

      window.__homeCardActions = cards.map(c => c.action);
      // window.__homeCardActions lưu THẲNG các hàm (đóng gói theo closure của
      // renderHomeSection), không phải tên hàm toàn cục — không lấy bằng
      // window[fnName] của bộ điều phối thông thường được, nên có 1 hàm cầu
      // nối riêng gọi lại đúng closure theo chỉ số.
      window.invokeHomeCardAction = function (idx) {
        const f = window.__homeCardActions[idx];
        if (typeof f === 'function') f();
      };
      const toneClasses = {
        brand: { border: 'border-l-brand-600', bg: 'bg-brand-100', text: 'text-brand-600' },
        amber: { border: 'border-l-amber-500', bg: 'bg-amber-100', text: 'text-amber-600' },
        danger: { border: 'border-l-danger-600', bg: 'bg-danger-100', text: 'text-danger-600' }
      };
      const container = document.getElementById('homeSection');
      container.innerHTML = `
        <div>
          <h2 class="text-lg font-bold text-gray-800">Chào ${escapeHtml(currentUser.name)} 👋</h2>
          <p class="text-sm text-gray-500">Hệ thống quản lý tài liệu · bản quyền phần mềm · dịch vụ CNTT.</p>
        </div>
        <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
          ${moduleCards.map((c, i) => {
            const a = moduleAccentClasses[c.accent];
            return `
            <div ${dc('invokeHomeModuleCardAction', i)} class="${a.bg} border ${a.ring} rounded-lg p-5 shadow-sm cursor-pointer transition-all hover:scale-[1.02] flex flex-col gap-3">
              <div class="flex items-center gap-3">
                <div class="${a.icon} p-3 rounded-full text-xl leading-none">${c.icon}</div>
                <h3 class="font-bold text-gray-800 text-base">${escapeHtml(c.label)}</h3>
              </div>
              <p class="text-xs text-gray-600 flex-1">${escapeHtml(c.desc)}</p>
              <div class="flex items-baseline gap-1.5">
                <span class="text-2xl font-bold ${a.stat}">${c.statValue}</span>
                <span class="text-xs text-gray-500">${escapeHtml(c.statLabel)}</span>
              </div>
            </div>`;
          }).join('')}
        </div>
        <div>
          <h3 class="text-sm font-bold text-gray-700 pt-2 border-t">Việc đang chờ bạn xử lý</h3>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          ${cards.map((c, i) => {
            const t = toneClasses[c.tone];
            return `
            <div ${dc('invokeHomeCardAction', i)} class="bg-white border rounded-lg p-4 shadow-sm border-l-4 ${t.border} flex justify-between items-center cursor-pointer transition-all hover:scale-[1.02]">
              <div>
                <p class="text-xs text-gray-500 uppercase font-bold">${escapeHtml(c.label)}</p>
                <h3 class="text-2xl font-bold text-gray-800">${c.value}</h3>
              </div>
              <div class="${t.bg} ${t.text} p-3 rounded-full">${c.icon}</div>
            </div>`;
          }).join('')}
        </div>
      `;
    }

    function switchAdminSubTab(subName) {
      if (!currentUser || !currentUser.perms.admin) return;

      const subs = { users: 'adminSubUsers', catalog: 'adminSubCatalog', workflow: 'adminSubWorkflow', processDocs: 'adminSubProcessDocs', log: 'adminSubLog', trash: 'adminSubTrash' };
      const btns = { users: 'btnAdminSubUsers', catalog: 'btnAdminSubCatalog', workflow: 'btnAdminSubWorkflow', processDocs: 'btnAdminSubProcessDocs', log: 'btnAdminSubLog', trash: 'btnAdminSubTrash' };

      Object.keys(subs).forEach(key => {
        document.getElementById(subs[key]).classList.toggle('hidden', key !== subName);
        document.getElementById(btns[key]).classList.toggle('active', key === subName);
      });

      if (subName === 'users') { renderDeptCheckboxes(); populatePermissionGroupSelect(); renderPermissionGroupList(); renderUsers(); renderPendingUsers(); loadEmailConfigToForm(); loadLdapConfigToForm(); loadUploadConfigToForm('doc'); loadUploadConfigToForm('contract'); ensureUserScopePickerReady().then(() => renderContractScopeCheckboxes()); }
      if (subName === 'catalog') { switchCatalogSubTab(catalogSubTabState || 'dept'); }
      if (subName === 'workflow') { renderWorkflowTab(); }
      if (subName === 'log') { renderSystemLogs(); }
      if (subName === 'trash') { loadAndRenderTrash(); }
    }
    // Nhớ lại đúng mục con Quản lý danh mục đang xem — tránh việc mỗi lần
    // quay lại tab "Hệ thống" đều bị nhảy về "Phòng ban" dù đang xem dở mục khác.
    let catalogSubTabState = null;
    function switchCatalogSubTab(subName) {
      catalogSubTabState = subName;
      const subs = { dept: 'catalogSubDept', doccat: 'catalogSubDoccat', org: 'catalogSubOrg', hcdv: 'catalogSubHcdv', budgetcat: 'catalogSubBudgetcat' };
      const btns = { dept: 'btnCatalogSubDept', doccat: 'btnCatalogSubDoccat', org: 'btnCatalogSubOrg', hcdv: 'btnCatalogSubHcdv', budgetcat: 'btnCatalogSubBudgetcat' };
      Object.keys(subs).forEach(key => {
        document.getElementById(subs[key]).classList.toggle('hidden', key !== subName);
        document.getElementById(btns[key]).classList.toggle('active', key === subName);
      });
      if (subName === 'dept') { renderDeptList(); }
      if (subName === 'doccat') { renderCatList(); }
      if (subName === 'org') { loadLicenseBootstrapData().then(renderCompanyList).catch(err => showToast(err.message || 'Không thể tải dữ liệu.', 'danger')); }
      if (subName === 'hcdv') { Promise.all([loadLicenseBootstrapData(), loadAllBudget2CategoriesForAdmin()]).then(renderBudgetItemCatalogTable).catch(err => showToast(err.message || 'Không thể tải dữ liệu.', 'danger')); }
      if (subName === 'budgetcat') { loadAllBudget2CategoriesForAdmin().then(renderBudget2CategoryTable).catch(err => showToast(err.message || 'Không thể tải dữ liệu.', 'danger')); }
    }
    // Ô chọn Phạm vi trong form Quản lý người dùng cần dữ liệu companies/orgUnits
    // của module Bản quyền — Admin có thể chưa từng mở tab Bản quyền trong
    // phiên này nên phải tự tải nếu chưa có, rồi vẽ lại badge phạm vi.
    async function ensureUserScopePickerReady() {
      const wasLoaded = licenseDB.loaded;
      if (!wasLoaded) await loadLicenseBootstrapData();
      populateScopePicker('user');
      populateScopePicker('userBudget');
      populateDeptOrgUnitOptions();
      if (!wasLoaded) { renderUsers(); renderDeptList(); }
    }

    function populateDropdowns() {
      const deptOptions = DB.depts.map(d => `<option value="${escapeHtml(d.name)}">${escapeHtml(d.name)}</option>`).join('');
      const catOptions = DB.cats.map(c => `<option value="${escapeHtml(c.name)}">${escapeHtml(c.name)}</option>`).join('');

      document.getElementById('filterDept').innerHTML = '<option value="">-- Tất cả phòng ban --</option>' + deptOptions;
      document.getElementById('uDept').innerHTML = deptOptions;
      document.getElementById('selCat').innerHTML = '<option value="">-- Chọn Phân Loại --</option>' + catOptions;

      updateUploadDeptDropdown();
    }

    function updateUploadDeptDropdown() {
      const selDept = document.getElementById('selDept');
      if (!selDept || !currentUser) return;
      const allowedDepts = DB.depts.filter(d => currentUser.perms?.uploadAll || (currentUser.perms?.uploadDepts && currentUser.perms.uploadDepts.includes(d.name)));

      if (allowedDepts.length > 0) {
        document.getElementById('uploadBox').classList.remove('hidden');
        selDept.innerHTML = '<option value="">-- Chọn Phòng Ban Trình --</option>' + allowedDepts.map(d => `<option value="${escapeHtml(d.name)}">${escapeHtml(d.name)}</option>`).join('');
      } else {
        document.getElementById('uploadBox').classList.add('hidden');
        switchSubTab('docs', 'list');
      }
      // Không có quyền tải lên thì chỉ còn 1 tab "Danh sách" — ẩn luôn thanh tab.
      document.getElementById('docSubTabBar').classList.toggle('hidden', allowedDepts.length === 0);
    }

    // --- QUẢN LÝ TÀI LIỆU ---
    function canUserViewDoc(user, doc) {
      if (!user || !doc) return false;
      if (user.perms?.admin) return true;
      if (doc.status === 'APPROVED') {
        if (user.perms?.viewApprovedAll) return true;
        if (user.perms?.viewApprovedDepts && user.perms.viewApprovedDepts.includes(doc.dept)) return true;
        if (doc.published) {
          if (user.perms?.viewPublishedAll) return true;
          if (user.perms?.viewPublishedDepts && user.perms.viewPublishedDepts.includes(doc.dept)) return true;
        }
      } else {
        if (user.perms?.viewDraftAll) return true;
        if (user.perms?.viewDraftDepts && user.perms.viewDraftDepts.includes(doc.dept)) return true;
        if (doc.creatorUsername === user.username) return true;
      }
      const deptConfig = DB.deptWorkflows[doc.dept];
      if (deptConfig && deptConfig.approvers && deptConfig.approvers[doc.currentStepOrder] === user.username) return true;
      return false;
    }

    function canUserDownloadDoc(user, doc) {
      if (!user || !doc) return false;
      if (user.perms?.admin) return true;
      if (user.perms?.downloadAll) return true;
      if (user.perms?.downloadDepts && user.perms.downloadDepts.includes(doc.dept)) return true;
      return false;
    }

    function canUserApproveDoc(user, doc) {
      if (!user || !doc || doc.status !== 'PENDING') return false;
      // Không tự duyệt/từ chối tài liệu do chính mình tạo (áp dụng cho MỌI
      // người kể cả Admin) — khớp với chặn tương ứng ở server (POST
      // /api/sync/docs), ẩn hẳn nút Duyệt/Từ chối thay vì để bấm rồi báo lỗi.
      if (doc.creatorUsername === user.username) return false;
      if (user.perms?.admin) return true;
      const deptConfig = DB.deptWorkflows[doc.dept];
      if (!deptConfig || !deptConfig.approvers) return false;
      return deptConfig.approvers[doc.currentStepOrder] === user.username;
    }

    // "Phát hành" — ai được phát hành 1 tài liệu Đã Duyệt: Admin, hoặc bất kỳ
    // ai nằm trong danh sách người duyệt (ở bất kỳ bước nào) của quy trình
    // đúng phòng ban tài liệu đó — mirror đúng canPublishDoc() ở server.js.
    function canUserPublishDoc(user, doc) {
      if (!user || !doc || doc.status !== 'APPROVED' || doc.published) return false;
      if (user.perms?.admin) return true;
      const deptConfig = DB.deptWorkflows[doc.dept];
      if (!deptConfig || !deptConfig.approvers) return false;
      return Object.values(deptConfig.approvers).includes(user.username);
    }

    function onDocFileChange() {
      if (document.getElementById('docMode').value === 'update') return; // tên khoá theo tài liệu gốc
      const files = document.getElementById('docFile').files;
      const isMulti = files.length > 1;
      const titleInput = document.getElementById('docTitle');
      titleInput.required = !isMulti;
      titleInput.placeholder = isMulti
        ? `Sẽ tự lấy theo tên từng file (${files.length} file đã chọn)`
        : 'Tên / Tiêu đề tài liệu';
    }

    // Lấy danh sách "tài liệu gốc" (mỗi nhóm phiên bản chỉ lấy bản mới nhất) mà
    // user hiện tại có quyền cập nhật: có quyền upload cho đúng phòng ban đó,
    // và KHÔNG còn phiên bản nào đang chờ duyệt (đúng quy tắc đã thống nhất).
    function getUpdatableDocGroups() {
      const latestByGroup = new Map();
      DB.docs.forEach(d => {
        const gid = d.docGroupId || d.id;
        const cur = latestByGroup.get(gid);
        if (!cur || (d.versionNo || 1) > (cur.versionNo || 1)) latestByGroup.set(gid, d);
      });
      return Array.from(latestByGroup.values()).filter(d => {
        if (d.status === 'PENDING') return false;
        return currentUser.perms?.admin || currentUser.perms?.uploadAll ||
          (currentUser.perms?.uploadDepts && currentUser.perms.uploadDepts.includes(d.dept));
      }).sort((a, b) => (a.code || '').localeCompare(b.code || ''));
    }

    function refreshUpdateTargetOptions() {
      const sel = document.getElementById('selUpdateTarget');
      const groups = getUpdatableDocGroups();
      sel.innerHTML = '<option value="">-- Chọn tài liệu --</option>' +
        groups.map(d => `<option value="${escapeHtml(String(d.docGroupId || d.id))}">${escapeHtml(d.code)} - ${escapeHtml(d.title)} (đang ${escapeHtml(d.ver)})</option>`).join('');
    }

    function onDocModeChange() {
      const mode = document.getElementById('docMode').value;
      const updateBox = document.getElementById('updateTargetBox');
      const multiHint = document.getElementById('multiHint');
      const fileInput = document.getElementById('docFile');
      const titleInput = document.getElementById('docTitle');
      const deptSelect = document.getElementById('selDept');
      const catSelect = document.getElementById('selCat');

      if (mode === 'update') {
        updateBox.classList.remove('hidden');
        multiHint.classList.add('hidden');
        fileInput.multiple = false;
        refreshUpdateTargetOptions();
        document.getElementById('selUpdateTarget').value = '';
        titleInput.value = '';
        titleInput.disabled = true;
        titleInput.required = false;
        titleInput.placeholder = 'Sẽ tự lấy theo tài liệu gốc';
        deptSelect.value = '';
        catSelect.value = '';
        deptSelect.disabled = true;
        catSelect.disabled = true;
      } else {
        updateBox.classList.add('hidden');
        multiHint.classList.remove('hidden');
        fileInput.multiple = true;
        titleInput.disabled = false;
        titleInput.required = fileInput.files.length <= 1;
        titleInput.placeholder = 'Tên / Tiêu đề tài liệu';
        deptSelect.disabled = false;
        catSelect.disabled = false;
        updateUploadDeptDropdown();
      }
    }

    function onUpdateTargetChange() {
      const gid = document.getElementById('selUpdateTarget').value;
      const deptSelect = document.getElementById('selDept');
      const catSelect = document.getElementById('selCat');
      const titleInput = document.getElementById('docTitle');
      if (!gid) {
        deptSelect.value = '';
        catSelect.value = '';
        titleInput.value = '';
        return;
      }
      const target = DB.docs.find(d => String(d.docGroupId || d.id) === String(gid));
      if (!target) return;
      deptSelect.value = target.dept;
      catSelect.value = target.cat;
      titleInput.value = target.title;
    }

    async function uploadDoc(e) {
      e.preventDefault();
      const mode = document.getElementById('docMode').value;
      const fileInput = document.getElementById('docFile');
      const files = Array.from(fileInput.files);
      if (files.length === 0) return showToast('Vui lòng chọn file tài liệu!', 'warning');

      // Kiểm tra nhanh phía client để UX tốt hơn. Đây KHÔNG phải lớp bảo mật thật —
      // server luôn tự kiểm tra lại (kể cả magic bytes, dung lượng, mã/version tự
      // sinh) và không tin dữ liệu client gửi. Danh sách đuôi được phép lấy từ
      // cấu hình Admin (mục "📎 Cấu Hình Loại File Được Phép Tải Lên") — rỗng =
      // không giới hạn.
      const docAllowedExt = (DB.docUploadConfig && DB.docUploadConfig.allowedExt) || [];
      if (docAllowedExt.length > 0) {
        const invalidFile = files.find(f => !docAllowedExt.includes((f.name.split('.').pop() || '').toLowerCase()));
        if (invalidFile) return showToast(`File "${invalidFile.name}": định dạng không được phép tải lên (chỉ nhận: ${docAllowedExt.map(e => '.' + e).join(', ')}).`, 'danger');
      }
      const maxBytes = (DB.maxPdfSizeMB || 20) * 1024 * 1024;
      const oversizeFile = files.find(f => f.size > maxBytes);
      if (oversizeFile) return showToast(`File "${oversizeFile.name}" vượt quá giới hạn cho phép (${DB.maxPdfSizeMB}MB).`, 'danger');
      if (mode === 'update' && files.length > 1) return showToast('Chế độ Cập nhật chỉ được chọn 1 file!', 'warning');

      let targetGroupId = null;
      if (mode === 'update') {
        targetGroupId = document.getElementById('selUpdateTarget').value;
        if (!targetGroupId) return showToast('Vui lòng chọn tài liệu cần cập nhật!', 'warning');
      }

      const baseTitle = document.getElementById('docTitle').value.trim();
      const selDept = document.getElementById('selDept').value;
      const cat = document.getElementById('selCat').value;
      const summary = document.getElementById('docSummary').value.trim();

      const submitBtn = document.querySelector('#docForm button[type="submit"]');
      submitBtn.disabled = true;
      submitBtn.textContent = `⏳ Đang tải lên ${files.length} file...`;

      try {
        const formData = new FormData();
        files.forEach(f => formData.append('files', f));
        formData.append('mode', mode);
        formData.append('dept', selDept);
        formData.append('cat', cat);
        formData.append('summary', summary);
        formData.append('title', baseTitle);
        if (targetGroupId) formData.append('targetGroupId', targetGroupId);

        const result = await apiFetch('/api/docs/upload', { method: 'POST', body: formData });
        if (!result) return;

        // Mã, phiên bản, (và với chế độ Cập nhật: cả phòng ban/phân loại/tên) do
        // server tự quyết định — sau khi upload xong tải lại toàn bộ dữ liệu
        // (bootstrap) để lấy đúng giá trị thật, không tự đoán ở client.
        await loadBootstrapData();
        const createdDocs = result.docs.map(p => DB.docs.find(d => d.id === p.id)).filter(Boolean);

        const actionLabel = mode === 'update' ? 'CẬP NHẬT PHIÊN BẢN' : 'TẢI LÊN';
        createdDocs.forEach(d => {
          logSystemAction('INTERACTION', mode === 'update' ? 'UPDATE_DOC_VERSION' : 'UPLOAD_DOC', `${actionLabel} tài liệu: ${d.code} (${d.ver}) - ${d.title}`, 'SUCCESS', d.code);
        });

        createdDocs.forEach(d => notifyNextApprover(d.id));

        showToast(`Đã tải lên và trình ký ${createdDocs.length} tài liệu thành công: ${createdDocs.map(d => d.code).join(', ')}`, 'success');
        document.getElementById('docForm').reset();
        document.getElementById('docMode').value = 'new';
        onDocModeChange();
        renderDocs();
        switchSubTab('docs', 'list');
      } catch (err) {
        showToast('Lỗi khi tải lên: ' + err.message, 'danger');
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = '📤 Tải Lên & Trình Ký Phê Duyệt';
      }
    }

    async function approveDoc(docId) {
      const doc = DB.docs.find(d => d.id === docId);
      if (!doc) return;
      // Trước đây không await/kiểm tra kết quả syncStorage — nếu server từ
      // chối (VD 409 do người khác vừa duyệt/từ chối cùng tài liệu gần như
      // đồng thời), UI vẫn báo "thành công" trong khi dữ liệu thật trên server
      // không đổi, lệch trạng thái tới khi tải lại trang. Lưu lại state cũ để
      // hoàn tác đúng khi server từ chối.
      const snapshot = { history: [...doc.history], currentStepOrder: doc.currentStepOrder, status: doc.status };

      const deptConfig = DB.deptWorkflows[doc.dept];
      const wf = DB.workflows.find(w => w.id === (doc.workflowId || deptConfig?.workflowId));
      const totalSteps = wf ? wf.steps.length : 1;

      doc.history.push({
        stepOrder: doc.currentStepOrder,
        action: 'APPROVED',
        by: currentUser.name,
        username: currentUser.username,
        at: new Date().toLocaleString('vi-VN')
      });

      if (doc.currentStepOrder < totalSteps) {
        doc.currentStepOrder += 1;
      } else {
        doc.status = 'APPROVED';
      }

      const ok = await syncStorage('docs');
      if (!ok) {
        doc.history = snapshot.history;
        doc.currentStepOrder = snapshot.currentStepOrder;
        doc.status = snapshot.status;
        renderDocs();
        return;
      }

      if (doc.status === 'APPROVED') {
        logSystemAction('INTERACTION', 'APPROVE_DOC_FINAL', `Phê duyệt hoàn tất tài liệu: ${doc.code}`, 'SUCCESS', doc.code);
      } else {
        notifyNextApprover(doc.id);
      }

      showToast('Đã phê duyệt tài liệu thành công!', 'success');
      renderDocs();
    }

    async function rejectDoc(docId) {
      const doc = DB.docs.find(d => d.id === docId);
      if (!doc) return;

      const reason = await showPrompt({
        title: 'Từ chối / trả về tài liệu',
        message: `Nhập lý do từ chối / trả về tài liệu [${doc.code}]:`,
        placeholder: 'Lý do...',
        required: true
      });
      if (reason === null) return;

      const snapshot = { history: [...doc.history], status: doc.status };
      doc.history.push({
        stepOrder: doc.currentStepOrder,
        action: 'REJECTED',
        by: currentUser.name,
        username: currentUser.username,
        reason: reason,
        at: new Date().toLocaleString('vi-VN')
      });
      doc.status = 'REJECTED';

      const ok = await syncStorage('docs');
      if (!ok) {
        doc.history = snapshot.history;
        doc.status = snapshot.status;
        renderDocs();
        return;
      }
      logSystemAction('INTERACTION', 'REJECT_DOC', `Từ chối tài liệu ${doc.code}. Lý do: ${reason}`, 'SUCCESS', doc.code);
      showToast('Đã từ chối tài liệu!', 'warning');
      renderDocs();
    }

    // "Phát hành" — bước RIÊNG sau khi Đã Duyệt, để phòng ban khác chỉ xem
    // được khi tài liệu ĐƯỢC CHỦ ĐỘNG phát hành (quyền viewPublishedAll/
    // viewPublishedDepts, tách biệt hoàn toàn với "Xem Đã Duyệt"). Đi qua 2
    // API riêng POST /api/docs/:id/publish|unpublish (không qua
    // syncStorage('docs')) vì đây không phải bước trong state machine duyệt
    // (validateWorkflowTransition ở server.js), chỉ là 1 cờ bật/tắt đơn giản.
    async function publishDoc(docId) {
      const doc = DB.docs.find(d => d.id === docId);
      if (!doc) return;
      const ok = await showConfirm({
        title: 'Phát hành tài liệu',
        message: `Phát hành tài liệu [${doc.code}] — phòng ban khác có quyền "Xem Phát hành" sẽ xem được tài liệu này. Tiếp tục?`
      });
      if (!ok) return;
      try {
        await apiFetch(`/api/docs/${docId}/publish`, { method: 'POST' });
      } catch (err) {
        showToast(err.message || 'Không thể phát hành tài liệu.', 'danger');
        return;
      }
      doc.published = true;
      doc.publishedBy = currentUser.name;
      doc.publishedAt = new Date().toLocaleString('vi-VN');
      logSystemAction('INTERACTION', 'PUBLISH_DOC', `Phát hành tài liệu ${doc.code}.`, 'SUCCESS', doc.code);
      showToast('Đã phát hành tài liệu!', 'success');
      renderDocs();
    }
    // Thu hồi phát hành — chỉ Admin (xem requireAdmin ở route server), dùng
    // khi phát hành nhầm/cần rút lại; tài liệu quay về đúng hiện trạng "Đã
    // Duyệt" như trước khi phát hành (ẩn khỏi "Xem Phát hành" của phòng khác).
    async function unpublishDoc(docId) {
      const doc = DB.docs.find(d => d.id === docId);
      if (!doc) return;
      const ok = await showConfirm({ title: 'Thu hồi phát hành', message: `Thu hồi phát hành tài liệu [${doc.code}]? Phòng ban khác sẽ không còn xem được qua "Xem Phát hành" nữa.`, danger: true });
      if (!ok) return;
      try {
        await apiFetch(`/api/docs/${docId}/unpublish`, { method: 'POST' });
      } catch (err) {
        showToast(err.message || 'Không thể thu hồi phát hành.', 'danger');
        return;
      }
      doc.published = false;
      doc.publishedBy = null;
      doc.publishedAt = null;
      logSystemAction('INTERACTION', 'UNPUBLISH_DOC', `Thu hồi phát hành tài liệu ${doc.code}.`, 'SUCCESS', doc.code);
      showToast('Đã thu hồi phát hành.', 'warning');
      renderDocs();
    }

    // Vẽ 1 dòng tài liệu (dùng chung cho dòng cha = phiên bản mới nhất, và dòng
    // con = các phiên bản cũ hơn khi mở rộng nhóm).
    function renderDocRow(d, { isChild = false, groupSize = 1, groupId = null } = {}) {
      const statusBadge = (d.status === 'APPROVED' ? `<span class="bg-green-100 text-green-800 text-[11px] font-bold px-2 py-0.5 rounded">Đã Duyệt</span>` :
                          d.status === 'PENDING' ? `<span class="bg-yellow-100 text-yellow-800 text-[11px] font-bold px-2 py-0.5 rounded">Chờ Duyệt (Bước ${d.currentStepOrder})</span>` :
                          `<span class="bg-red-100 text-red-800 text-[11px] font-bold px-2 py-0.5 rounded">Từ Chối</span>`) +
                          (d.published ? ` <span class="bg-purple-100 text-purple-800 text-[11px] font-bold px-2 py-0.5 rounded" title="Phát hành bởi ${escapeHtml(d.publishedBy || '')} lúc ${escapeHtml(d.publishedAt || '')}">📢 Đã Phát Hành</span>` : '');

      const canDownload = canUserDownloadDoc(currentUser, d);
      const canApprove = canUserApproveDoc(currentUser, d);
      const hasVersions = !isChild && groupSize > 1;
      const isExpanded = groupId && expandedGroups.has(groupId);

      const expandToggle = hasVersions
        ? `<button ${dc('toggleVersionGroup', `${escapeJsAttr(String(groupId))}`)} class="text-gray-500 hover:text-gray-800 font-bold mr-1 w-3 inline-block" title="Xem các phiên bản trước">${isExpanded ? '▾' : '▸'}</button>`
        : '';
      const versionBadge = hasVersions
        ? `<span class="ml-1 bg-slate-200 text-slate-700 text-[10px] font-bold px-1.5 py-0.5 rounded align-middle" title="${groupSize} phiên bản">🕒 v${d.versionNo || 1}</span>`
        : '';

      const isAdmin = !!(currentUser && currentUser.perms && currentUser.perms.admin);
      const canPublishDoc = canUserPublishDoc(currentUser, d);
      // Cột chọn dòng dùng chung cho 2 việc: Xóa hàng loạt (chỉ Admin) VÀ
      // Duyệt/Từ chối hàng loạt (Admin hoặc đúng người duyệt bước hiện tại) —
      // hiện ô tick nếu user có khả năng làm ÍT NHẤT 1 trong 2 việc trên dòng
      // này, nút bấm thật ở thanh công cụ bên trên tự ẩn/hiện riêng theo từng
      // việc (xem updateBulkDeleteButton()).
      const selectCell = (isAdmin || canApprove)
        ? `<td class="border p-2 text-center">${!isChild ? `<input type="checkbox" class="docSelectCheckbox" value="${escapeJsAttr(String(groupId || d.docGroupId || d.id))}" ${dchg('onDocSelectChange')}>` : ''}</td>`
        : '';

      return `
        <tr class="hover:bg-gray-50 ${isChild ? 'bg-gray-50' : ''}">
          ${selectCell}
          <td class="border p-2 font-mono font-bold text-xs ${isChild ? 'pl-6 text-gray-500 font-normal' : ''}">
            ${isChild ? '↳ ' : expandToggle}${escapeHtml(d.code)}${versionBadge}
          </td>
          <td class="border p-2">
            <div class="font-bold text-blue-900">${escapeHtml(d.title)}</div>
            <div class="text-gray-500 text-[11px]">${escapeHtml(d.summary)}</div>
          </td>
          <td class="border p-2">${escapeHtml(d.dept)}</td>
          <td class="border p-2">${escapeHtml(d.cat)}</td>
          <td class="border p-2 text-center font-bold">${escapeHtml(d.ver)}</td>
          <td class="border p-2">${statusBadge}</td>
          <td class="border p-2 text-center">
            <div class="inline-flex items-center gap-1">
              <button ${dc('openViewDocModal', d.id)} title="Xem" class="text-xs bg-brand-600 text-white w-7 h-7 rounded font-semibold shadow-sm hover:bg-brand-700 transition-colors">👁️</button>
              ${canApprove ? `<button ${dc('approveDoc', d.id)} title="Duyệt" class="text-xs bg-success-600 text-white w-7 h-7 rounded font-semibold shadow-sm hover:bg-success-700 transition-colors">✅</button>
                              <button ${dc('rejectDoc', d.id)} title="Từ chối" class="text-xs bg-danger-600 text-white w-7 h-7 rounded font-semibold shadow-sm hover:bg-danger-700 transition-colors">↩️</button>` : ''}
              ${canPublishDoc ? `<button ${dc('publishDoc', d.id)} title="Phát hành" class="text-xs bg-purple-600 text-white w-7 h-7 rounded font-semibold shadow-sm hover:bg-purple-700 transition-colors">📢</button>` : ''}
              ${(() => {
                const menuItems = [
                  !isChild ? `<button ${dc('openDocDetailModalFromMenu', String(groupId))} class="block w-full text-left px-3 py-2 text-xs hover:bg-gray-100">📋 Chi tiết</button>` : '',
                  canDownload ? `<button ${dc('downloadDocFromMenu', d.id)} class="block w-full text-left px-3 py-2 text-xs hover:bg-gray-100">⬇️ Tải</button>` : '',
                  isAdmin && d.published ? `<button ${dc('unpublishDoc', d.id)} class="block w-full text-left px-3 py-2 text-xs text-amber-700 hover:bg-amber-50">📢 Thu hồi phát hành</button>` : '',
                  isAdmin && !isChild ? `<button ${dc('deleteDocGroupFromMenu', String(groupId || d.docGroupId || d.id), d.code)} class="block w-full text-left px-3 py-2 text-xs text-danger-700 hover:bg-danger-50">🗑️ Xóa</button>` : ''
                ].filter(Boolean).join('');
                if (!menuItems) return '';
                const menuId = `rowMenu_${d.id}`;
                return `
                  <button ${dc('toggleRowMenu', LIVE_EVENT, menuId)} class="text-xs bg-gray-200 text-gray-700 w-7 h-7 rounded font-semibold hover:bg-gray-300" title="Thêm thao tác">⋮</button>
                  <div id="${menuId}" class="row-action-menu hidden fixed w-36 bg-white border rounded shadow-lg z-[80] text-left overflow-hidden">${menuItems}</div>
                `;
              })()}
            </div>
          </td>
        </tr>
      `;
    }

    function toggleVersionGroup(gid) {
      if (expandedGroups.has(gid)) expandedGroups.delete(gid); else expandedGroups.add(gid);
      renderDocs();
    }

    // Menu "⋮" thao tác phụ trên mỗi dòng tài liệu — dùng position:fixed định vị
    // bằng JS (thay vì absolute) để không bị cắt bởi vùng cuộn ngang của bảng.
    function closeAllRowMenus() {
      document.querySelectorAll('.row-action-menu').forEach(m => m.classList.add('hidden'));
    }
    // 3 hàm cầu nối cho menu "⋮" — đóng menu đang mở TRƯỚC khi thực hiện thao
    // tác chính, gộp 2 hành động cũ vốn nối bằng ";" trong 1 onclick= duy nhất.
    function openDocDetailModalFromMenu(groupId) { closeAllRowMenus(); openDocDetailModal(groupId); }
    function downloadDocFromMenu(id) { closeAllRowMenus(); downloadDoc(id); }
    function deleteDocGroupFromMenu(groupId, code) { closeAllRowMenus(); deleteDocGroup(groupId, code); }

    function toggleRowMenu(e, menuId) {
      // stopPropagation() KHÔNG đủ — nó chỉ chặn sự kiện lan tiếp lên các node
      // TỔ TIÊN, nhưng cả 2 listener liên quan (dispatchDelegatedEvent gọi hàm
      // này, và closeAllRowMenus ở dưới) đều đăng ký trực tiếp trên `document`
      // — cùng 1 node, nên stopPropagation không ngăn được listener còn lại
      // chạy tiếp NGAY SAU trong cùng lượt click này, đóng luôn menu vừa mở
      // trước khi trình duyệt kịp vẽ (menu mở-rồi-đóng trong tích tắc, người
      // dùng chỉ thấy "không phản ứng gì"). stopImmediatePropagation() mới
      // chặn được các listener khác trên CÙNG node.
      e.stopImmediatePropagation();
      e.stopPropagation();
      const menu = document.getElementById(menuId);
      if (!menu) return;
      const wasOpen = !menu.classList.contains('hidden');
      closeAllRowMenus();
      if (wasOpen) return;

      // (bug thật, không riêng gì bảng Ngân sách) e.currentTarget ở đây LUÔN
      // là `document` — bộ điều phối sự kiện gọi hàm này qua fn.apply(el,
      // ...) từ 1 listener gắn trên document (xem dispatchDelegatedEvent),
      // nên currentTarget của event gốc phản ánh đúng nơi listener native
      // đang gắn (document), KHÔNG phải nút bấm thật sự. `this` mới là nút
      // bấm thật (được set qua .apply(el, ...)) — dùng `this` để định vị menu
      // đúng cạnh nút, nếu không getBoundingClientRect() ném lỗi ngay (menu
      // không bao giờ mở được, lỗi âm thầm chỉ thấy trong console).
      const btnRect = this.getBoundingClientRect();
      menu.classList.remove('hidden');
      const menuRect = menu.getBoundingClientRect();
      let left = btnRect.right - menuRect.width;
      let top = btnRect.bottom + 4;
      if (top + menuRect.height > window.innerHeight) top = btnRect.top - menuRect.height - 4;
      if (left < 4) left = 4;
      menu.style.left = `${left}px`;
      menu.style.top = `${top}px`;
    }

    document.addEventListener('click', closeAllRowMenus);

    // Dùng chung cho MỌI bảng có nhiều nút thao tác/dòng (không riêng Tài
    // liệu) — gộp các thao tác ít dùng hơn vào 1 menu "⋮" thả xuống, tái sử
    // dụng đúng cơ chế định vị/đóng-mở đã có ở trên (toggleRowMenu/
    // closeAllRowMenus/.row-action-menu), chỉ để lại TRÊN dòng 1-2 nút quan
    // trọng/tần suất cao nhất (VD Duyệt/Từ chối). Trả về '' nếu không có mục
    // nào (menuItems toàn chuỗi rỗng do bị ẩn theo quyền).
    function renderRowActionsMenu(menuId, items) {
      const menuItems = items.filter(Boolean).join('');
      if (!menuItems) return '';
      return `
        <button ${dc('toggleRowMenu', LIVE_EVENT, menuId)} class="text-xs bg-gray-200 text-gray-700 w-7 h-7 rounded font-semibold hover:bg-gray-300 shrink-0" title="Thêm thao tác">⋮</button>
        <div id="${menuId}" class="row-action-menu hidden fixed w-44 bg-white border rounded shadow-lg z-[80] text-left overflow-hidden">${menuItems}</div>
      `;
    }

    function renderDocs() {
      const tbody = document.getElementById('docTableBody');
      if (!tbody) return;

      const isAdmin = !!(currentUser && currentUser.perms && currentUser.perms.admin);
      // Cột chọn dòng/"chọn tất cả" hiện cho Admin (xóa hàng loạt) HOẶC bất kỳ
      // ai đang là người duyệt của ÍT NHẤT 1 tài liệu nào đó (duyệt/từ chối
      // hàng loạt) — không chỉ riêng Admin như trước.
      const canBulkActDocs = isAdmin || DB.docs.some(d => canUserApproveDoc(currentUser, d));
      document.getElementById('thDocSelectAll').classList.toggle('hidden', !canBulkActDocs);
      document.getElementById('thDocSelectAll').querySelector('input').checked = false;

      // Gộp các phiên bản cùng 1 tài liệu (cùng docGroupId) lại thành 1 nhóm,
      // sắp theo versionNo giảm dần — phần tử đầu là phiên bản mới nhất.
      const viewableDocs = DB.docs.filter(d => canUserViewDoc(currentUser, d));
      const groupMap = new Map();
      viewableDocs.forEach(d => {
        const gid = String(d.docGroupId || d.id);
        if (!groupMap.has(gid)) groupMap.set(gid, []);
        groupMap.get(gid).push(d);
      });
      groupMap.forEach(arr => arr.sort((a, b) => (b.versionNo || 1) - (a.versionNo || 1)));
      const allGroups = Array.from(groupMap.entries()).map(([gid, versions]) => ({ gid, latest: versions[0], versions }));

      // Cập nhật Dashboard Counters — tính theo phiên bản MỚI NHẤT của mỗi tài liệu
      document.getElementById('dashTotal').innerText = allGroups.length;
      document.getElementById('dashApproved').innerText = allGroups.filter(g => g.latest.status === 'APPROVED').length;
      document.getElementById('dashPending').innerText = allGroups.filter(g => g.latest.status === 'PENDING').length;
      document.getElementById('dashRejected').innerText = allGroups.filter(g => g.latest.status === 'REJECTED').length;

      // Filtering (áp dụng trên phiên bản mới nhất của mỗi nhóm)
      const dept = document.getElementById('filterDept').value;
      const status = currentFilterCard || document.getElementById('filterStatus').value;
      const fromDate = document.getElementById('filterFromDate').value;
      const toDate = document.getElementById('filterToDate').value;
      const kw = document.getElementById('filterKeyword').value.toLowerCase().trim();

      let filteredGroups = allGroups.filter(g => {
        const d = g.latest;
        if (dept && d.dept !== dept) return false;
        // "PUBLISHED" không phải giá trị status thật (chỉ APPROVED/PENDING/
        // REJECTED) — là cờ published RIÊNG đi kèm status APPROVED, nên xử lý
        // tách biệt khỏi so sánh status thông thường bên dưới.
        if (status === 'PUBLISHED') { if (!(d.status === 'APPROVED' && d.published)) return false; }
        else if (status && d.status !== status) return false;
        if (fromDate && new Date(d.createdAt) < new Date(fromDate)) return false;
        if (toDate && new Date(d.createdAt) > new Date(toDate + 'T23:59:59')) return false;
        if (kw && !(d.code.toLowerCase().includes(kw) || d.title.toLowerCase().includes(kw) || d.summary.toLowerCase().includes(kw))) return false;
        return true;
      });

      // Pagination (theo số TÀI LIỆU/nhóm, không phải theo số dòng phiên bản)
      const totalItems = filteredGroups.length;
      const totalPages = Math.ceil(totalItems / pageSize) || 1;
      if (currentPage > totalPages) currentPage = totalPages;

      const startIdx = (currentPage - 1) * pageSize;
      const pageGroups = filteredGroups.slice(startIdx, startIdx + pageSize);

      if (pageGroups.length === 0) {
        tbody.innerHTML = `<tr><td colspan="${canBulkActDocs ? 8 : 7}" class="text-center p-4 text-gray-500">Không tìm thấy tài liệu phù hợp.</td></tr>`;
      } else {
        tbody.innerHTML = pageGroups.map(g => {
          let rowsHtml = renderDocRow(g.latest, { isChild: false, groupSize: g.versions.length, groupId: g.gid });
          if (g.versions.length > 1 && expandedGroups.has(g.gid)) {
            rowsHtml += g.versions.slice(1).map(v => renderDocRow(v, { isChild: true, groupId: g.gid })).join('');
          }
          return rowsHtml;
        }).join('');
      }

      // Chỉ giữ lại lựa chọn của các nhóm vẫn còn hiển thị (đổi trang/lọc thì bỏ chọn nhóm không còn thấy)
      const visibleGids = new Set(pageGroups.map(g => g.gid));
      selectedDocGroups.forEach(gid => { if (!visibleGids.has(gid)) selectedDocGroups.delete(gid); });
      document.querySelectorAll('.docSelectCheckbox').forEach(cb => { cb.checked = selectedDocGroups.has(cb.value); });
      updateBulkDeleteButton();

      renderPagination(totalItems, totalPages);
    }

    function onDocSelectChange() {
      selectedDocGroups.clear();
      document.querySelectorAll('.docSelectCheckbox:checked').forEach(cb => selectedDocGroups.add(cb.value));
      updateBulkDeleteButton();
    }

    function toggleSelectAllDocs(checked) {
      document.querySelectorAll('.docSelectCheckbox').forEach(cb => { cb.checked = checked; });
      onDocSelectChange();
    }

    // Cột chọn dòng dùng CHUNG cho 2 việc (Xóa hàng loạt/Duyệt+Từ chối hàng
    // loạt) nên phải tự tính riêng từng nút hiện hay ẩn — không được chỉ dựa
    // vào "có đang chọn gì không", vì giờ người chỉ có quyền duyệt (không
    // phải Admin) cũng chọn được dòng, nhưng KHÔNG được thấy nút Xóa.
    function getSelectedApprovableDocs() {
      const out = [];
      selectedDocGroups.forEach(gid => {
        const candidates = DB.docs.filter(d => String(d.docGroupId || d.id) === gid);
        if (!candidates.length) return;
        candidates.sort((a, b) => (b.versionNo || 1) - (a.versionNo || 1));
        const latest = candidates[0];
        if (canUserApproveDoc(currentUser, latest)) out.push(latest);
      });
      return out;
    }
    function updateBulkDeleteButton() {
      const isAdmin = !!(currentUser && currentUser.perms && currentUser.perms.admin);
      const delBtn = document.getElementById('btnBulkDeleteDocs');
      if (delBtn) {
        delBtn.classList.toggle('hidden', !isAdmin || selectedDocGroups.size === 0);
        document.getElementById('bulkDeleteCount').innerText = selectedDocGroups.size;
      }
      const approvableDocs = getSelectedApprovableDocs();
      const appBtn = document.getElementById('btnBulkApproveDocs');
      const rejBtn = document.getElementById('btnBulkRejectDocs');
      if (appBtn) { appBtn.classList.toggle('hidden', approvableDocs.length === 0); document.getElementById('bulkApproveCount').innerText = approvableDocs.length; }
      if (rejBtn) { rejBtn.classList.toggle('hidden', approvableDocs.length === 0); document.getElementById('bulkRejectCount').innerText = approvableDocs.length; }
    }
    async function bulkApproveSelectedDocs() {
      const docs = getSelectedApprovableDocs();
      if (!docs.length) return;
      const ok = await showConfirm({ title: 'Duyệt hàng loạt', message: `Duyệt ${docs.length} tài liệu đã chọn?` });
      if (!ok) return;
      const snapshots = docs.map(d => ({ d, history: [...d.history], currentStepOrder: d.currentStepOrder, status: d.status }));
      docs.forEach(doc => {
        const deptConfig = DB.deptWorkflows[doc.dept];
        const wf = DB.workflows.find(w => w.id === (doc.workflowId || deptConfig?.workflowId));
        const totalSteps = wf ? wf.steps.length : 1;
        doc.history.push({ stepOrder: doc.currentStepOrder, action: 'APPROVED', by: currentUser.name, username: currentUser.username, at: new Date().toLocaleString('vi-VN') });
        if (doc.currentStepOrder < totalSteps) doc.currentStepOrder += 1; else doc.status = 'APPROVED';
      });
      const okSync = await syncStorage('docs');
      if (!okSync) {
        snapshots.forEach(({ d, history, currentStepOrder, status }) => { d.history = history; d.currentStepOrder = currentStepOrder; d.status = status; });
        renderDocs();
        return;
      }
      docs.forEach(doc => {
        if (doc.status === 'APPROVED') logSystemAction('INTERACTION', 'APPROVE_DOC_FINAL', `Phê duyệt hoàn tất tài liệu: ${doc.code}`, 'SUCCESS', doc.code);
        else notifyNextApprover(doc.id);
      });
      showToast(`Đã phê duyệt ${docs.length} tài liệu.`, 'success');
      selectedDocGroups.clear();
      renderDocs();
    }
    async function bulkRejectSelectedDocs() {
      const docs = getSelectedApprovableDocs();
      if (!docs.length) return;
      const reason = await showPrompt({
        title: 'Từ chối / trả về hàng loạt',
        message: `Nhập lý do từ chối / trả về cho ${docs.length} tài liệu đã chọn:`,
        placeholder: 'Lý do...',
        required: true
      });
      if (reason === null) return;
      const snapshots = docs.map(d => ({ d, history: [...d.history], status: d.status }));
      docs.forEach(doc => {
        doc.history.push({ stepOrder: doc.currentStepOrder, action: 'REJECTED', by: currentUser.name, username: currentUser.username, reason, at: new Date().toLocaleString('vi-VN') });
        doc.status = 'REJECTED';
      });
      const okSync = await syncStorage('docs');
      if (!okSync) {
        snapshots.forEach(({ d, history, status }) => { d.history = history; d.status = status; });
        renderDocs();
        return;
      }
      docs.forEach(doc => logSystemAction('INTERACTION', 'REJECT_DOC', `Từ chối tài liệu ${doc.code}. Lý do: ${reason}`, 'SUCCESS', doc.code));
      showToast(`Đã từ chối ${docs.length} tài liệu.`, 'warning');
      selectedDocGroups.clear();
      renderDocs();
    }

    function filterByCard(status) {
      currentFilterCard = status;
      document.querySelectorAll('.dash-card').forEach(c => c.classList.remove('active-card'));
      const activeCard = document.getElementById(status ? `card-${status}` : 'card-ALL');
      if (activeCard) activeCard.classList.add('active-card');
      currentPage = 1;
      renderDocs();
      switchSubTab('docs', 'list');
    }

    function onFilterChange() {
      currentPage = 1;
      renderDocs();
    }

    function changePageSize(val) {
      pageSize = parseInt(val, 10);
      currentPage = 1;
      renderDocs();
    }

    function renderPagination(totalItems, totalPages) {
      document.getElementById('pageInfoText').innerText = `Tổng: ${totalItems} tài liệu (Trang ${currentPage}/${totalPages})`;
      const btnsContainer = document.getElementById('paginationButtons');
      btnsContainer.innerHTML = '';

      for (let i = 1; i <= totalPages; i++) {
        btnsContainer.innerHTML += `<button ${dc('goToPage', i)} class="px-2.5 py-1 text-xs rounded font-bold ${i === currentPage ? 'bg-blue-600 text-white' : 'bg-gray-200 text-gray-700 hover:bg-gray-300'}">${i}</button>`;
      }
    }

    function goToPage(page) {
      currentPage = page;
      renderDocs();
    }

    // Nội dung file không còn gửi kèm trong bootstrap (giảm tải cho nhiều người
    // dùng đồng thời) — chỉ tải riêng khi thực sự bấm Xem/Tải, qua
    // GET /api/docs/:id/file (server tự kiểm tra lại quyền xem/tải).
    // Tài liệu mới: server stream thẳng file nhị phân từ đĩa (Content-Type PDF
    // thật) — trả về dạng blob. Tài liệu cũ (chưa chạy migration, còn base64
    // trong CSDL): server vẫn trả JSON như trước — giữ đường phục vụ cũ song
    // song để tương thích ngược.
    let currentViewObjectUrl = null;
    async function fetchDocFile(docId, mode) {
      const res = await fetch(`/api/docs/${docId}/file?mode=${mode}`, { credentials: 'same-origin' });
      const contentType = res.headers.get('content-type') || '';
      if (!res.ok) {
        if (res.status === 401) showLoginScreen();
        let msg = `Lỗi HTTP ${res.status}`;
        try { const body = await res.json(); if (body && body.error) msg = body.error; } catch (e) { /* no body */ }
        const err = new Error(msg);
        err.status = res.status;
        throw err;
      }
      if (contentType.includes('application/json')) {
        const body = await res.json();
        return { kind: 'legacy', fileName: body.fileName, fileType: body.fileType, fileData: body.fileData };
      }
      const blob = await res.blob();
      const disposition = res.headers.get('content-disposition') || '';
      const match = /filename="([^"]*)"/.exec(disposition);
      return { kind: 'blob', blob, fileName: match ? match[1] : 'document.pdf', fileType: contentType };
    }

    async function openViewDocModal(docId) {
      const doc = DB.docs.find(d => d.id === docId);
      if (!doc) return showToast('Không tìm thấy tài liệu!', 'danger');
      if (!canUserViewDoc(currentUser, doc)) return showToast('Bạn không có quyền xem tài liệu này!', 'danger');

      document.getElementById('viewModalTitle').innerText = `📄 Xem Tài Liệu: ${doc.title}`;
      document.getElementById('viewModalSub').innerText = `Mã: ${doc.code} | Phiên bản: ${doc.ver} | Phòng ban: ${doc.dept} | Loại: ${doc.cat}`;
      document.getElementById('viewModalFooterInfo').innerText = `Người tạo: ${doc.createdBy} - Trích lược: ${doc.summary}`;

      const container = document.getElementById('viewModalContent');
      container.innerHTML = `<div class="p-8 text-center text-gray-500 text-sm">⏳ Đang tải nội dung tài liệu...</div>`;
      document.getElementById('viewDocModal').classList.remove('hidden');

      let file;
      try {
        file = await fetchDocFile(docId, 'view');
      } catch (e) {
        container.innerHTML = `<div class="p-8 text-center text-red-600 text-sm">${escapeHtml(e.message || 'Không thể tải nội dung tài liệu.')}</div>`;
        return;
      }

      // Dọn object URL của lần xem trước (nếu có) trước khi tạo cái mới, tránh
      // rò rỉ bộ nhớ khi mở xem nhiều tài liệu liên tiếp trong cùng phiên.
      if (currentViewObjectUrl) { URL.revokeObjectURL(currentViewObjectUrl); currentViewObjectUrl = null; }

      const fileUrl = file.kind === 'blob' ? (currentViewObjectUrl = URL.createObjectURL(file.blob)) : file.fileData;
      if (fileUrl) {
        if (file.fileType && (file.fileType.includes('pdf') || (file.kind === 'legacy' && file.fileData.startsWith('data:application/pdf')))) {
          // Lưu ý: KHÔNG dùng thuộc tính sandbox ở đây. Đã kiểm chứng bằng Chromium
          // thật: bất kỳ giá trị sandbox nào (kể cả "allow-scripts") đều khiến
          // Chrome/Edge chặn hẳn việc render PDF từ data:/blob: URI (ERR_BLOCKED_BY_CLIENT).
          // Việc bỏ sandbox vẫn an toàn vì trình duyệt luôn gán cho nó origin "null"
          // (cô lập hoàn toàn khỏi trang cha) bất kể có sandbox hay không — đã
          // kiểm chứng script trong iframe không đọc được DOM/tiêu đề của trang cha.
          container.innerHTML = `<iframe src="${fileUrl}#toolbar=0&navpanes=0&scrollbar=0" class="w-full h-[500px] border-0 rounded bg-white shadow"></iframe>`;
        } else if (file.fileType && (file.fileType.includes('image') || (file.kind === 'legacy' && file.fileData.startsWith('data:image/')))) {
          container.innerHTML = `<img src="${fileUrl}" class="max-h-[500px] max-w-full object-contain rounded shadow">`;
        } else {
          container.innerHTML = `<div class="p-8 text-center text-gray-600 space-y-2">
            <p class="font-bold text-base">📄 Định dạng tệp: ${escapeHtml(file.fileName)}</p>
            <p class="text-xs">Xem trực tiếp áp dụng cho PDF/Hình ảnh. Dùng nút Tải file nếu được cấp quyền.</p>
          </div>`;
        }
      } else {
        container.innerHTML = `<div class="p-8 text-center text-gray-500 text-sm">Tài liệu không có nội dung file.</div>`;
      }

      logSystemAction('INTERACTION', 'VIEW_DOC', `Xem tài liệu: ${doc.code} (${doc.ver})`, 'SUCCESS', doc.code);
    }

    async function downloadDoc(docId) {
      const doc = DB.docs.find(d => d.id === docId);
      if (!doc) return showToast('Không tìm thấy tài liệu!', 'danger');
      if (!canUserDownloadDoc(currentUser, doc)) return showToast('Bạn không có quyền tải tài liệu này!', 'danger');

      let file;
      try {
        file = await fetchDocFile(docId, 'download');
      } catch (e) {
        return showToast(e.message || 'Không thể tải tài liệu.', 'danger');
      }

      const fileUrl = file.kind === 'blob' ? URL.createObjectURL(file.blob) : file.fileData;
      if (!fileUrl) return showToast('Tài liệu không có nội dung file.', 'warning');

      const link = document.createElement('a');
      link.href = fileUrl;
      link.download = file.fileName || doc.fileName || 'document.pdf';
      document.body.appendChild(link);
      link.click();
      link.remove();
      // Trì hoãn thu hồi blob URL một chút — thu hồi ngay lập tức có thể làm
      // hỏng việc tải xuống trên một số trình duyệt nếu file còn đang đọc dở.
      if (file.kind === 'blob') setTimeout(() => URL.revokeObjectURL(fileUrl), 5000);

      logSystemAction('INTERACTION', 'DOWNLOAD_DOC', `Tải tài liệu: ${doc.code} (${doc.ver})`, 'SUCCESS', doc.code);
    }

    // --- XÓA TÀI LIỆU (XÓA MỀM) — chỉ Admin. Server tự ghi audit log, không
    // phụ thuộc client (đảm bảo không thể xóa mà không để lại dấu vết). ---
    async function deleteDocGroup(groupId, code) {
      const ok = await showConfirm({
        title: 'Xóa tài liệu',
        message: `Xóa toàn bộ phiên bản của tài liệu [${code}]? Sẽ được chuyển vào Thùng Rác, có thể khôi phục lại sau.`,
        danger: true, confirmText: 'Xóa'
      });
      if (!ok) return;
      await performDeleteDocs([groupId]);
    }

    async function bulkDeleteSelectedDocs() {
      const groupIds = Array.from(selectedDocGroups);
      if (groupIds.length === 0) return;

      const ok = await showConfirm({
        title: 'Xóa nhiều tài liệu',
        message: groupIds.length > 10
          ? `Bạn sắp xóa ${groupIds.length} tài liệu cùng lúc. Sẽ được chuyển vào Thùng Rác, có thể khôi phục lại sau.`
          : `Xóa ${groupIds.length} tài liệu đã chọn? Sẽ được chuyển vào Thùng Rác, có thể khôi phục lại sau.`,
        danger: true, confirmText: 'Xóa',
        requiredText: groupIds.length > 10 ? 'XÓA' : null
      });
      if (!ok) return;
      await performDeleteDocs(groupIds);
    }

    async function performDeleteDocs(groupIds) {
      try {
        const result = await apiFetch('/api/docs/delete', { method: 'POST', body: JSON.stringify({ groupIds }) });
        showToast(`Đã chuyển ${result.deletedCount} phiên bản tài liệu vào Thùng Rác.`, 'success');
        selectedDocGroups.clear();
        await loadBootstrapData();
        renderDocs();
      } catch (e) {
        showToast(e.message || 'Không thể xóa tài liệu.', 'danger');
      }
    }

    // --- THÙNG RÁC: xem, khôi phục, xóa vĩnh viễn (chỉ Admin) ---
    let selectedTrashGroups = new Set();

    async function loadAndRenderTrash() {
      const tbody = document.getElementById('trashTableBody');
      if (!tbody) return;
      getPaginationState('trash').page = 1;
      tbody.innerHTML = `<tr><td colspan="7" class="text-center p-4 text-gray-500">⏳ Đang tải...</td></tr>`;
      selectedTrashGroups.clear();
      updateTrashActionButtons();

      try {
        const data = await apiFetch('/api/docs/trash');
        renderTrash(data.docs || []);
      } catch (e) {
        tbody.innerHTML = `<tr><td colspan="7" class="text-center p-4 text-red-600">${escapeHtml(e.message || 'Không thể tải Thùng Rác.')}</td></tr>`;
      }
    }

    let lastTrashDocsCache = []; // dữ liệu thùng rác lần tải gần nhất — dùng để render lại khi đổi trang, không cần gọi lại API
    function rerenderTrashPage() { renderTrash(lastTrashDocsCache); }
    function renderTrash(trashDocs) {
      const tbody = document.getElementById('trashTableBody');
      if (!tbody) return;
      lastTrashDocsCache = trashDocs;

      // Gộp theo doc_group_id giống danh sách chính — 1 dòng đại diện, xóa/khôi
      // phục áp dụng cho cả nhóm (mọi phiên bản đã xóa cùng lúc).
      const groupMap = new Map();
      trashDocs.forEach(d => {
        const gid = String(d.docGroupId || d.id);
        if (!groupMap.has(gid)) groupMap.set(gid, []);
        groupMap.get(gid).push(d);
      });

      if (groupMap.size === 0) {
        tbody.innerHTML = `<tr><td colspan="7" class="text-center p-4 text-gray-500">Thùng rác trống.</td></tr>`;
        renderPaginationBar('trashPaginationBox', 'trash', 0, 'rerenderTrashPage', { itemLabel: 'tài liệu' });
        return;
      }

      const groupEntries = Array.from(groupMap.entries());
      const pageEntries = paginateSlice('trash', groupEntries);
      tbody.innerHTML = pageEntries.map(([gid, versions]) => {
        versions.sort((a, b) => (b.versionNo || 1) - (a.versionNo || 1));
        const latest = versions[0];
        return `
          <tr class="hover:bg-gray-50">
            <td class="border p-2 text-center"><input type="checkbox" class="trashSelectCheckbox" value="${escapeJsAttr(gid)}" ${dchg('onTrashSelectChange')}></td>
            <td class="border p-2 font-mono font-bold text-xs">${escapeHtml(latest.code)}${versions.length > 1 ? ` <span class="text-gray-400">(${versions.length} phiên bản)</span>` : ''}</td>
            <td class="border p-2">${escapeHtml(latest.title)}</td>
            <td class="border p-2">${escapeHtml(latest.dept)}</td>
            <td class="border p-2">${escapeHtml(latest.deletedBy || '')}</td>
            <td class="border p-2">${latest.deletedAt ? new Date(latest.deletedAt).toLocaleString('vi-VN') : ''}</td>
            <td class="border p-2 text-center space-x-1">
              <button ${dc('restoreTrashGroup', `${escapeJsAttr(gid)}`, `${escapeJsAttr(latest.code)}`)} class="text-xs btn-success px-2 py-0.5 rounded font-bold">Khôi Phục</button>
              <button ${dc('purgeTrashGroup', `${escapeJsAttr(gid)}`, `${escapeJsAttr(latest.code)}`)} class="text-xs bg-red-700 text-white px-2 py-0.5 rounded font-bold">Xóa Vĩnh Viễn</button>
            </td>
          </tr>
        `;
      }).join('');
      renderPaginationBar('trashPaginationBox', 'trash', groupEntries.length, 'rerenderTrashPage', { itemLabel: 'tài liệu' });
    }

    function toggleSelectAllTrash(checked) {
      document.querySelectorAll('.trashSelectCheckbox').forEach(cb => { cb.checked = checked; });
      onTrashSelectChange();
    }

    function onTrashSelectChange() {
      selectedTrashGroups.clear();
      document.querySelectorAll('.trashSelectCheckbox:checked').forEach(cb => selectedTrashGroups.add(cb.value));
      updateTrashActionButtons();
    }

    function updateTrashActionButtons() {
      const restoreBtn = document.getElementById('btnTrashRestore');
      const purgeBtn = document.getElementById('btnTrashPurge');
      restoreBtn.classList.toggle('hidden', selectedTrashGroups.size === 0);
      purgeBtn.classList.toggle('hidden', selectedTrashGroups.size === 0);
      document.getElementById('trashRestoreCount').innerText = selectedTrashGroups.size;
      document.getElementById('trashPurgeCount').innerText = selectedTrashGroups.size;
    }

    async function restoreTrashGroup(groupId, code) {
      const ok = await showConfirm({ title: 'Khôi phục tài liệu', message: `Khôi phục tài liệu [${code}]?`, confirmText: 'Khôi Phục' });
      if (!ok) return;
      await performRestoreDocs([groupId]);
    }

    async function bulkRestoreTrash() {
      const groupIds = Array.from(selectedTrashGroups);
      if (groupIds.length === 0) return;
      const ok = await showConfirm({ title: 'Khôi phục nhiều tài liệu', message: `Khôi phục ${groupIds.length} tài liệu đã chọn?`, confirmText: 'Khôi Phục' });
      if (!ok) return;
      await performRestoreDocs(groupIds);
    }

    async function performRestoreDocs(groupIds) {
      try {
        const result = await apiFetch('/api/docs/restore', { method: 'POST', body: JSON.stringify({ groupIds }) });
        showToast(`Đã khôi phục ${result.restoredCount} phiên bản tài liệu.`, 'success');
        await loadBootstrapData();
        loadAndRenderTrash();
      } catch (e) {
        showToast(e.message || 'Không thể khôi phục tài liệu.', 'danger');
      }
    }

    async function purgeTrashGroup(groupId, code) {
      const ok = await showConfirm({
        title: 'Xóa vĩnh viễn',
        message: `XÓA VĨNH VIỄN tài liệu [${code}]? Thao tác này KHÔNG THỂ hoàn tác.`,
        danger: true, confirmText: 'Xóa Vĩnh Viễn', requiredText: 'XÓA'
      });
      if (!ok) return;
      await performPurgeDocs([groupId]);
    }

    async function bulkPurgeTrash() {
      const groupIds = Array.from(selectedTrashGroups);
      if (groupIds.length === 0) return;
      const ok = await showConfirm({
        title: 'Xóa vĩnh viễn nhiều tài liệu',
        message: `Bạn sắp XÓA VĨNH VIỄN ${groupIds.length} tài liệu — KHÔNG THỂ hoàn tác.`,
        danger: true, confirmText: 'Xóa Vĩnh Viễn', requiredText: 'XÓA'
      });
      if (!ok) return;
      await performPurgeDocs(groupIds);
    }

    async function performPurgeDocs(groupIds) {
      try {
        const result = await apiFetch('/api/docs/purge', { method: 'POST', body: JSON.stringify({ groupIds }) });
        showToast(`Đã xóa vĩnh viễn ${result.purgedCount} phiên bản tài liệu.`, 'success');
        loadAndRenderTrash();
      } catch (e) {
        showToast(e.message || 'Không thể xóa vĩnh viễn tài liệu.', 'danger');
      }
    }

    function closeViewDocModal() {
      document.getElementById('viewDocModal').classList.add('hidden');
      if (currentViewObjectUrl) { URL.revokeObjectURL(currentViewObjectUrl); currentViewObjectUrl = null; }
    }

    // Modal "Xem chi tiết": liệt kê toàn bộ phiên bản của 1 tài liệu — người
    // upload, người đã duyệt/từ chối (rút từ history), trạng thái, tóm tắt.
    function openDocDetailModal(groupId) {
      const versions = DB.docs
        .filter(d => String(d.docGroupId || d.id) === String(groupId) && canUserViewDoc(currentUser, d))
        .sort((a, b) => (b.versionNo || 1) - (a.versionNo || 1));
      if (versions.length === 0) return showToast('Không tìm thấy tài liệu hoặc bạn không có quyền xem!', 'danger');

      const latest = versions[0];
      document.getElementById('docDetailTitle').innerText = `📋 Chi Tiết Tài Liệu: ${latest.title}`;
      document.getElementById('docDetailSub').innerText = `Mã: ${latest.code} | Phòng ban: ${latest.dept} | Loại: ${latest.cat} | ${versions.length} phiên bản`;

      const container = document.getElementById('docDetailContent');
      container.innerHTML = versions.map(v => {
        const statusBadge = v.status === 'APPROVED' ? `<span class="bg-green-100 text-green-800 text-[11px] font-bold px-2 py-0.5 rounded">Đã Duyệt</span>` :
                            v.status === 'PENDING' ? `<span class="bg-yellow-100 text-yellow-800 text-[11px] font-bold px-2 py-0.5 rounded">Chờ Duyệt (Bước ${v.currentStepOrder})</span>` :
                            `<span class="bg-red-100 text-red-800 text-[11px] font-bold px-2 py-0.5 rounded">Từ Chối</span>`;

        const history = Array.isArray(v.history) ? v.history : [];
        const historyHtml = history.length > 0
          ? history.map(h => `
              <div class="flex items-start gap-2 text-[11px] text-gray-600">
                <span class="${h.action === 'APPROVED' ? 'text-green-700' : 'text-red-700'} font-bold">${h.action === 'APPROVED' ? '✅ Duyệt' : '❌ Từ chối'}</span>
                <span>bởi <b>${escapeHtml(h.by)}</b> (${escapeHtml(h.username)}) lúc ${escapeHtml(h.at)}${h.reason ? ` — Lý do: ${escapeHtml(h.reason)}` : ''}</span>
              </div>
            `).join('')
          : `<p class="text-[11px] text-gray-400 italic">Chưa có ai xử lý phiên bản này.</p>`;

        const canDownload = canUserDownloadDoc(currentUser, v);

        return `
          <div class="bg-white border rounded p-3 space-y-1.5">
            <div class="flex justify-between items-center flex-wrap gap-1">
              <span class="font-bold text-slate-800">🕒 Phiên bản ${v.ver} ${v === latest ? '<span class=\'text-[10px] text-blue-600\'>(mới nhất)</span>' : ''}</span>
              ${statusBadge}
            </div>
            <p class="text-xs text-gray-700"><b>Người upload:</b> ${escapeHtml(v.createdBy)} — ${escapeHtml(v.createdAt ? new Date(v.createdAt).toLocaleString('vi-VN') : '')}</p>
            <p class="text-xs text-gray-700"><b>Tóm tắt:</b> ${escapeHtml(v.summary)}</p>
            <div class="border-t pt-1.5 space-y-1">${historyHtml}</div>
            <div class="flex gap-1.5 pt-1">
              <button ${dc('openViewDocModal', v.id)} class="text-xs bg-blue-600 text-white px-2 py-1 rounded font-semibold hover:bg-blue-700">Xem</button>
              ${canDownload ? `<button ${dc('downloadDoc', v.id)} class="text-xs btn-secondary px-2 py-1 rounded font-semibold">Tải</button>` : ''}
            </div>
          </div>
        `;
      }).join('');

      document.getElementById('docDetailModal').classList.remove('hidden');
    }

    function closeDocDetailModal() {
      document.getElementById('docDetailModal').classList.add('hidden');
    }

    // --- QUẢN LÝ QUY TRÌNH ---
    function renderWorkflowTab() {
      renderDeptWorkflowConfig();
      renderWorkflowTemplates();
    }

    function renderDeptWorkflowConfig() {
      const container = document.getElementById('deptWorkflowConfigContainer');
      if (!container) return;

      container.innerHTML = DB.depts.map(deptObj => {
        const dept = deptObj.name;
        const config = DB.deptWorkflows[dept] || { workflowId: 'WF_1STEP', approvers: {} };
        const selectedWf = DB.workflows.find(w => w.id === config.workflowId) || DB.workflows[0];

        const wfOptions = DB.workflows.map(w => `<option value="${w.id}" ${w.id === config.workflowId ? 'selected' : ''}>${escapeHtml(w.name)}</option>`).join('');

        return `
          <div class="bg-white p-3 rounded border space-y-2">
            <div class="flex flex-wrap justify-between items-center gap-2 border-b pb-2">
              <h4 class="font-bold text-emerald-900 text-sm">🏬 Phòng Ban: ${escapeHtml(dept)}</h4>
              <div class="flex flex-wrap items-center gap-2">
                <label class="text-xs font-semibold text-gray-600 whitespace-nowrap">Mẫu Quy Trình:</label>
                <select id="wfSelect_${escapeHtml(dept)}" ${dchg('onDeptWfSelectChange', `${escapeJsAttr(dept)}`)} class="border p-1 rounded text-xs bg-white font-bold">
                  ${wfOptions}
                </select>
                <button ${dc('saveDeptWorkflow', `${escapeJsAttr(dept)}`)} class="btn-primary text-xs px-3 py-1 rounded font-bold whitespace-nowrap">Lưu Gán Quy Trình</button>
              </div>
            </div>
            <div id="approverSteps_${escapeHtml(dept)}" class="grid grid-cols-1 md:grid-cols-2 gap-2 pt-1">
              ${renderApproverStepInputs(dept, selectedWf, config.approvers)}
            </div>
          </div>
        `;
      }).join('');
    }

    function renderApproverStepInputs(dept, selectedWf, approvers) {
      if (!selectedWf || !selectedWf.steps) return '';
      return selectedWf.steps.map(step => {
        const currentApprover = approvers ? approvers[step.order] || '' : '';
        const userOptions = DB.users.map(u => `<option value="${u.username}" ${u.username === currentApprover ? 'selected' : ''}>${escapeHtml(u.name)} (${u.username})</option>`).join('');
        return `
          <div class="flex items-center gap-2 text-xs">
            <span class="font-bold text-gray-600 min-w-[120px]">Bước ${step.order}: ${escapeHtml(step.name)}</span>
            <select id="approver_${escapeHtml(dept)}_${step.order}" class="border p-1 rounded bg-white font-semibold">
              <option value="">-- Chọn Người Duyệt --</option>
              ${userOptions}
            </select>
          </div>
        `;
      }).join('');
    }

    // Chỉ đổi hiển thị các bước duyệt theo mẫu quy trình vừa chọn (chưa lưu lên
    // server) — cho phép chỉnh nhiều phòng ban cùng lúc rồi mới bấm lưu.
    function onDeptWfSelectChange(dept) {
      const wfSelect = document.getElementById(`wfSelect_${dept}`);
      const stepsContainer = document.getElementById(`approverSteps_${dept}`);
      if (!wfSelect || !stepsContainer) return;
      const selectedWf = DB.workflows.find(w => w.id === wfSelect.value);
      stepsContainer.innerHTML = renderApproverStepInputs(dept, selectedWf, {});
    }

    function readDeptWorkflowFromForm(dept) {
      const wfSelect = document.getElementById(`wfSelect_${dept}`);
      if (!wfSelect) return null;

      const selectedWfId = wfSelect.value;
      const selectedWf = DB.workflows.find(w => w.id === selectedWfId);

      let approvers = {};
      if (selectedWf && selectedWf.steps) {
        selectedWf.steps.forEach(step => {
          const appEl = document.getElementById(`approver_${dept}_${step.order}`);
          if (appEl) approvers[step.order] = appEl.value;
        });
      }
      return { workflowId: selectedWfId, approvers };
    }

    async function saveDeptWorkflow(dept) {
      const config = readDeptWorkflowFromForm(dept);
      if (!config) return;

      const prev = DB.deptWorkflows[dept];
      DB.deptWorkflows[dept] = config;
      const ok = await syncStorage('deptWorkflows');
      if (!ok) { DB.deptWorkflows[dept] = prev; return; }

      logSystemAction('CONFIG', 'UPDATE_DEPT_WORKFLOW', `Cập nhật gán quy trình cho phòng ban [${dept}] sang [${config.workflowId}]`, 'SUCCESS', dept);
      showToast(`Đã lưu cấu hình quy trình cho ${dept}!`, 'success');
    }

    async function saveAllDeptWorkflows() {
      const prev = DB.deptWorkflows;
      const next = {};
      DB.depts.forEach(d => {
        const config = readDeptWorkflowFromForm(d.name);
        if (config) next[d.name] = config;
      });

      DB.deptWorkflows = next;
      const ok = await syncStorage('deptWorkflows');
      if (!ok) { DB.deptWorkflows = prev; return; }

      logSystemAction('CONFIG', 'UPDATE_DEPT_WORKFLOW', `Cập nhật gán quy trình cho tất cả phòng ban (${DB.depts.length} phòng ban)`, 'SUCCESS', 'ALL');
      showToast(`Đã lưu cấu hình quy trình cho tất cả ${DB.depts.length} phòng ban!`, 'success');
    }

    function renderWorkflowTemplates() {
      const tbody = document.getElementById('workflowTableBody');
      if (!tbody) return;

      tbody.innerHTML = DB.workflows.map(w => `
        <tr class="hover:bg-gray-50">
          <td class="border p-2 font-mono font-bold">${escapeHtml(w.id)}</td>
          <td class="border p-2 font-semibold">${escapeHtml(w.name)}</td>
          <td class="border p-2 font-bold text-center">${w.steps ? w.steps.length : 0} bước</td>
          <td class="border p-2">${w.steps ? w.steps.map(s => `<span class="bg-slate-100 text-slate-800 text-[11px] px-2 py-0.5 rounded border mr-1">Bước ${s.order}: ${escapeHtml(s.name)}</span>`).join('') : ''}</td>
          <td class="border p-2 text-center space-x-1">
            <button ${dc('editWorkflowTemplate', w.id)} class="bg-blue-600 text-white px-2 py-0.5 rounded font-bold">Sửa</button>
            <button ${dc('deleteWorkflowTemplate', w.id)} class="bg-red-600 text-white px-2 py-0.5 rounded font-bold">Xóa</button>
          </td>
        </tr>
      `).join('');
    }

    function addStepRow(name = '') {
      const container = document.getElementById('stepBuilderContainer');
      const stepCount = container.children.length + 1;
      if (stepCount > 5) return showToast('Tối đa 5 bước phê duyệt!', 'warning');

      const row = document.createElement('div');
      row.className = 'flex items-center gap-2 step-row';
      row.innerHTML = `
        <span class="font-bold text-xs text-gray-500 w-16">Bước ${stepCount}:</span>
        <input placeholder="Tên bước (VD: Trưởng phòng)" value="${escapeHtml(name)}" class="step-name-input border p-1 rounded text-xs flex-1" required>
        <button type="button" ${dc('removeStepRowAndReorder', LIVE_EL)} class="text-xs text-red-600 font-bold hover:underline">Xóa</button>
      `;
      container.appendChild(row);
    }

    function reorderStepRows() {
      const container = document.getElementById('stepBuilderContainer');
      Array.from(container.children).forEach((row, idx) => {
        row.querySelector('span').innerText = `Bước ${idx + 1}:`;
      });
    }
    // Nút "Xóa" trên mỗi dòng bước phê duyệt — el (LIVE_EL) chính là nút vừa
    // bấm, .parentElement là dòng .step-row chứa nó.
    function removeStepRowAndReorder(el) {
      el.parentElement.remove();
      reorderStepRows();
    }

    async function saveWorkflowTemplate(e) {
      e.preventDefault();
      const editingCode = document.getElementById('editingWfCode').value;
      const code = document.getElementById('wfCode').value.trim().toUpperCase();
      const name = document.getElementById('wfName').value.trim();

      const stepInputs = document.querySelectorAll('.step-name-input');
      if (stepInputs.length === 0) return showToast('Vui lòng thêm ít nhất 1 bước duyệt!', 'warning');

      const steps = Array.from(stepInputs).map((inp, idx) => ({
        order: idx + 1,
        name: inp.value.trim()
      }));

      const prevWorkflows = DB.workflows;
      if (editingCode) {
        const idx = DB.workflows.findIndex(w => w.id === editingCode);
        if (idx !== -1) DB.workflows = DB.workflows.map((w, i) => i === idx ? { id: editingCode, name, steps } : w);
      } else {
        if (DB.workflows.some(w => w.id === code)) return showToast('Mã quy trình này đã tồn tại!', 'danger');
        DB.workflows = [...DB.workflows, { id: code, name, steps }];
      }

      const ok = await syncStorage('workflows');
      if (!ok) { DB.workflows = prevWorkflows; return; }
      logSystemAction('CONFIG', 'SAVE_WORKFLOW_TEMPLATE', `Lưu mẫu quy trình [${code}] - ${name}`, 'SUCCESS', code);
      showToast('Đã lưu mẫu quy trình!', 'success');
      resetWorkflowForm();
      renderWorkflowTab();
    }

    function editWorkflowTemplate(code) {
      const wf = DB.workflows.find(w => w.id === code);
      if (!wf) return;

      document.getElementById('editingWfCode').value = wf.id;
      document.getElementById('wfCode').value = wf.id;
      document.getElementById('wfCode').disabled = true;
      document.getElementById('wfName').value = wf.name;

      const container = document.getElementById('stepBuilderContainer');
      container.innerHTML = '';
      if (wf.steps) {
        wf.steps.forEach(s => addStepRow(s.name));
      }

      document.getElementById('btnCancelWf').classList.remove('hidden');
    }

    async function deleteWorkflowTemplate(code) {
      const ok = await showConfirm({ title: 'Xóa mẫu quy trình', message: `Bạn có chắc chắn muốn xóa mẫu quy trình [${code}]?`, danger: true, confirmText: 'Xóa' });
      if (!ok) return;
      const prevWorkflows = DB.workflows;
      DB.workflows = DB.workflows.filter(w => w.id !== code);
      const syncOk = await syncStorage('workflows');
      if (!syncOk) { DB.workflows = prevWorkflows; return; }
      logSystemAction('CONFIG', 'DELETE_WORKFLOW_TEMPLATE', `Xóa mẫu quy trình [${code}]`, 'SUCCESS', code);
      showToast(`Đã xóa mẫu quy trình [${code}].`, 'success');
      renderWorkflowTab();
    }

    function resetWorkflowForm() {
      document.getElementById('editingWfCode').value = '';
      document.getElementById('wfCode').value = '';
      document.getElementById('wfCode').disabled = false;
      document.getElementById('wfName').value = '';
      document.getElementById('stepBuilderContainer').innerHTML = '';
      document.getElementById('btnCancelWf').classList.add('hidden');
      addStepRow();
    }

    // --- QUẢN TRỊ ADMIN ---
    // Đơn vị tổ chức (licenseDB.orgUnits) tải riêng/lười (xem
    // ensureUserScopePickerReady) nên ô chọn chỉ có dữ liệu SAU khi đã tải —
    // gọi lại hàm này mỗi khi licenseDB sẵn sàng để không hiện ô chọn rỗng.
    function populateDeptOrgUnitOptions() {
      const sel = document.getElementById('txtDeptOrgUnit');
      if (!sel) return;
      const prevValue = sel.value;
      const options = licenseDB.orgUnits.map(u => {
        const company = companyOfOrgUnit(u.id);
        const label = (company ? company.name + ' — ' : '') + orgUnitPath(u.id);
        return `<option value="${u.id}">${escapeHtml(label)}</option>`;
      }).join('');
      sel.innerHTML = '<option value="">-- Chưa gán --</option>' + options;
      sel.value = prevValue;
    }

    function renderDeptList() {
      const ul = document.getElementById('deptList');
      if (!ul) return;
      ul.innerHTML = DB.depts.map(d => `
        <li class="p-2 flex justify-between items-center hover:bg-gray-50">
          <span>${escapeHtml(d.name)} <span class="text-gray-400 font-mono">(${escapeHtml(d.abbr)})</span>${d.orgUnitId && licenseDB.loaded ? ` <span class="text-indigo-500">— ${escapeHtml(orgUnitPath(d.orgUnitId))}</span>` : ''}</span>
          <span class="space-x-2">
            <button ${dc('editDept', d.id)} class="text-xs text-blue-600 font-bold hover:underline">Sửa</button>
            <button ${dc('deleteDept', `${escapeJsAttr(d.name)}`)} class="text-xs text-red-600 font-bold hover:underline">Xóa</button>
          </span>
        </li>
      `).join('');
    }

    function editDept(id) {
      const d = DB.depts.find(item => item.id === id);
      if (!d) return;
      document.getElementById('editDeptId').value = d.id;
      document.getElementById('txtDeptName').value = d.name;
      document.getElementById('txtDeptAbbr').value = d.abbr;
      document.getElementById('txtDeptOrgUnit').value = d.orgUnitId || '';
      document.getElementById('btnSaveDept').innerText = 'Cập Nhật';
      document.getElementById('btnCancelDept').classList.remove('hidden');
    }

    function resetDeptForm() {
      document.getElementById('editDeptId').value = '';
      document.getElementById('txtDeptName').value = '';
      document.getElementById('txtDeptAbbr').value = '';
      document.getElementById('txtDeptOrgUnit').value = '';
      document.getElementById('btnSaveDept').innerText = 'Thêm';
      document.getElementById('btnCancelDept').classList.add('hidden');
    }

    // Nút "Xóa" trong renderDeptList() gọi dc('deleteDept', ...) nhưng hàm này
    // trước đây không hề tồn tại — bấm Xóa không có phản hồi gì (dispatch chỉ
    // console.error im lặng). Server đã tự chặn xóa dept còn tài liệu/người
    // dùng/phân quyền/quy trình tham chiếu, chỉ cần gọi đúng syncStorage.
    async function deleteDept(name) {
      const ok = await showConfirm({
        title: 'Xóa phòng ban', message: `Xóa phòng ban [${name}]? Chỉ xóa được nếu không còn tài liệu/người dùng nào thuộc phòng ban này.`,
        danger: true, confirmText: 'Xóa'
      });
      if (!ok) return;
      const prevDepts = DB.depts;
      DB.depts = DB.depts.filter(d => d.name !== name);
      const syncOk = await syncStorage('depts');
      if (!syncOk) { DB.depts = prevDepts; return; }
      logSystemAction('CONFIG', 'DELETE_DEPT', `Xóa phòng ban: ${name}`, 'SUCCESS', name);
      showToast(`Đã xóa phòng ban ${name}.`, 'success');
      populateDropdowns();
      renderDeptList();
      renderDeptCheckboxes();
    }

    async function saveDept(e) {
      e.preventDefault();
      const editId = document.getElementById('editDeptId').value;
      const val = document.getElementById('txtDeptName').value.trim();
      const abbr = document.getElementById('txtDeptAbbr').value.trim().toUpperCase();
      const orgUnitId = document.getElementById('txtDeptOrgUnit').value || null;
      if (!val || !abbr) return;
      if (!/^[A-Z0-9]{1,10}$/.test(abbr)) return showToast('Viết tắt chỉ gồm chữ/số không dấu, tối đa 10 ký tự!', 'warning');
      if (DB.depts.some(d => d.name === val && String(d.id) !== String(editId))) return showToast('Phòng ban đã tồn tại!', 'danger');
      if (DB.depts.some(d => d.abbr === abbr && String(d.id) !== String(editId))) return showToast(`Viết tắt [${abbr}] đã được dùng bởi phòng ban khác!`, 'danger');

      const prevDepts = DB.depts;
      const isRename = editId && DB.depts.some(d => String(d.id) === String(editId) && d.name !== val);
      if (editId) {
        DB.depts = DB.depts.map(d => String(d.id) === String(editId) ? { id: d.id, name: val, abbr, orgUnitId } : d);
      } else {
        DB.depts = [...DB.depts, { name: val, abbr, orgUnitId }];
      }
      const ok = await syncStorage('depts');
      if (!ok) { DB.depts = prevDepts; return; }

      logSystemAction('CONFIG', editId ? 'UPDATE_DEPT' : 'CREATE_DEPT', `${editId ? 'Cập nhật' : 'Tạo mới'} phòng ban: ${val} (${abbr})`, 'SUCCESS', val);
      showToast(`Đã ${editId ? 'cập nhật' : 'thêm'} phòng ban ${val}.`, 'success');
      populateDropdowns();
      renderDeptList();
      renderDeptCheckboxes();
    }

    function renderCatList() {
      const ul = document.getElementById('catList');
      if (!ul) return;
      ul.innerHTML = DB.cats.map(c => `
        <li class="p-2 flex justify-between items-center hover:bg-gray-50">
          <span>${escapeHtml(c.name)} <span class="text-gray-400 font-mono">(${escapeHtml(c.abbr)})</span></span>
          <span class="space-x-2">
            <button ${dc('editCat', c.id)} class="text-xs text-blue-600 font-bold hover:underline">Sửa</button>
            <button ${dc('deleteCat', `${escapeJsAttr(c.name)}`)} class="text-xs text-red-600 font-bold hover:underline">Xóa</button>
          </span>
        </li>
      `).join('');
    }

    function editCat(id) {
      const c = DB.cats.find(item => item.id === id);
      if (!c) return;
      document.getElementById('editCatId').value = c.id;
      document.getElementById('txtCatName').value = c.name;
      document.getElementById('txtCatAbbr').value = c.abbr;
      document.getElementById('btnSaveCat').innerText = 'Cập Nhật';
      document.getElementById('btnCancelCat').classList.remove('hidden');
    }

    function resetCatForm() {
      document.getElementById('editCatId').value = '';
      document.getElementById('txtCatName').value = '';
      document.getElementById('txtCatAbbr').value = '';
      document.getElementById('btnSaveCat').innerText = 'Thêm';
      document.getElementById('btnCancelCat').classList.add('hidden');
    }

    // Tương tự deleteDept() ở trên — hàm deleteCat() trước đây cũng không tồn
    // tại dù nút "Xóa" ở renderCatList() gọi dc('deleteCat', ...).
    async function deleteCat(name) {
      const ok = await showConfirm({
        title: 'Xóa phân loại', message: `Xóa phân loại [${name}]? Chỉ xóa được nếu không còn tài liệu nào thuộc phân loại này.`,
        danger: true, confirmText: 'Xóa'
      });
      if (!ok) return;
      const prevCats = DB.cats;
      DB.cats = DB.cats.filter(c => c.name !== name);
      const syncOk = await syncStorage('cats');
      if (!syncOk) { DB.cats = prevCats; return; }
      logSystemAction('CONFIG', 'DELETE_CAT', `Xóa phân loại: ${name}`, 'SUCCESS', name);
      showToast(`Đã xóa phân loại ${name}.`, 'success');
      populateDropdowns();
      renderCatList();
    }

    async function saveCat(e) {
      e.preventDefault();
      const editId = document.getElementById('editCatId').value;
      const val = document.getElementById('txtCatName').value.trim();
      const abbr = document.getElementById('txtCatAbbr').value.trim().toUpperCase();
      if (!val || !abbr) return;
      if (!/^[A-Z0-9]{1,10}$/.test(abbr)) return showToast('Viết tắt chỉ gồm chữ/số không dấu, tối đa 10 ký tự!', 'warning');
      if (DB.cats.some(c => c.name === val && String(c.id) !== String(editId))) return showToast('Loại tài liệu đã tồn tại!', 'danger');
      if (DB.cats.some(c => c.abbr === abbr && String(c.id) !== String(editId))) return showToast(`Viết tắt [${abbr}] đã được dùng bởi phân loại khác!`, 'danger');

      const prevCats = DB.cats;
      const isRename = editId && DB.cats.some(c => String(c.id) === String(editId) && c.name !== val);
      if (editId) {
        DB.cats = DB.cats.map(c => String(c.id) === String(editId) ? { id: c.id, name: val, abbr } : c);
      } else {
        DB.cats = [...DB.cats, { name: val, abbr }];
      }
      const ok = await syncStorage('cats');
      if (!ok) { DB.cats = prevCats; return; }

      logSystemAction('CONFIG', editId ? 'UPDATE_CAT' : 'CREATE_CAT', `${editId ? 'Cập nhật' : 'Tạo mới'} phân loại: ${val} (${abbr})`, 'SUCCESS', val);
      showToast(`Đã ${editId ? 'cập nhật' : 'thêm'} phân loại ${val}.`, 'success');
      populateDropdowns();
      renderCatList();
    }

    function renderDeptCheckboxes() {
      const makeBoxes = (prefix) => DB.depts.map(d => `
        <label class="flex items-center gap-1.5 text-gray-700 cursor-pointer">
          <input type="checkbox" class="${prefix}Dept" value="${escapeHtml(d.name)}">
          <span>${escapeHtml(d.name)}</span>
        </label>
      `).join('');

      document.getElementById('pUploadDeptContainer').innerHTML = makeBoxes('pUpload');
      document.getElementById('pViewDraftDeptContainer').innerHTML = makeBoxes('pViewDraft');
      document.getElementById('pViewApprovedDeptContainer').innerHTML = makeBoxes('pViewApproved');
      document.getElementById('pViewPublishedDeptContainer').innerHTML = makeBoxes('pViewPublished');
      document.getElementById('pDownloadDeptContainer').innerHTML = makeBoxes('pDownload');
      // Cùng danh sách phòng ban, dùng cho modal Nhóm Quyền (id tiền tố "g").
      document.getElementById('gUploadDeptContainer').innerHTML = makeBoxes('gUpload');
      document.getElementById('gViewDraftDeptContainer').innerHTML = makeBoxes('gViewDraft');
      document.getElementById('gViewApprovedDeptContainer').innerHTML = makeBoxes('gViewApproved');
      document.getElementById('gViewPublishedDeptContainer').innerHTML = makeBoxes('gViewPublished');
      document.getElementById('gDownloadDeptContainer').innerHTML = makeBoxes('gDownload');
    }

    // Phạm vi Công ty/Phòng được tạo của module Hợp đồng & Bảo lãnh — tách
    // riêng khỏi renderDeptCheckboxes() vì cần danh mục licenseDB.companies
    // (chỉ chắc chắn đã tải xong sau ensureUserScopePickerReady(), xem
    // switchAdminSubTab()), không dùng chung thời điểm gọi với các mục còn lại.
    function renderContractScopeCheckboxes() {
      const companyBoxes = (prefix) => licenseDB.companies.map(c => `
        <label class="flex items-center gap-1.5 text-gray-700 cursor-pointer">
          <input type="checkbox" class="${prefix}Company" value="${c.id}">
          <span>${escapeHtml(c.name)}</span>
        </label>
      `).join('');
      const deptBoxes = (prefix) => DB.depts.map(d => `
        <label class="flex items-center gap-1.5 text-gray-700 cursor-pointer">
          <input type="checkbox" class="${prefix}Dept" value="${escapeHtml(d.name)}">
          <span>${escapeHtml(d.name)}</span>
        </label>
      `).join('');
      const pCompanyBox = document.getElementById('pContractCompanyContainer');
      const gCompanyBox = document.getElementById('gContractCompanyContainer');
      const pDeptBox = document.getElementById('pContractDeptContainer');
      const gDeptBox = document.getElementById('gContractDeptContainer');
      if (pCompanyBox) pCompanyBox.innerHTML = companyBoxes('pContract');
      if (gCompanyBox) gCompanyBox.innerHTML = companyBoxes('gContract');
      if (pDeptBox) pDeptBox.innerHTML = deptBoxes('pContract');
      if (gDeptBox) gDeptBox.innerHTML = deptBoxes('gContract');
    }

    // Quyền HIỂN THỊ (client-side, chỉ để dựng UI) của 1 user: nếu có gán
    // Nhóm quyền, luôn lấy đúng quyền của nhóm (ghi đè hoàn toàn perms riêng)
    // — khớp với cách server resolveUserPerms() quyết định quyền hiệu lực
    // thật sự, để danh sách User không hiện sai quyền so với thực tế.
    function resolveDisplayPerms(u) {
      if (u.permissionGroupId) {
        const g = DB.permissionGroups.find(g => g.id === u.permissionGroupId);
        if (g) return g.perms || {};
      }
      return u.perms || {};
    }
    function populatePermissionGroupSelect() {
      const sel = document.getElementById('uPermissionGroupId');
      if (!sel) return;
      const current = sel.value;
      sel.innerHTML = '<option value="">-- Không dùng nhóm (tự chọn quyền riêng bên dưới) --</option>'
        + DB.permissionGroups.map(g => `<option value="${g.id}">${escapeHtml(g.name)}</option>`).join('');
      if (DB.permissionGroups.some(g => String(g.id) === current)) sel.value = current;
    }

    function toggleScopeGroup(allId, deptClass) {
      const isAll = document.getElementById(allId).checked;
      document.querySelectorAll(`.${deptClass}`).forEach(cb => {
        cb.disabled = isAll;
        if (isAll) cb.checked = false;
      });
    }

    // Tóm tắt quyền dạng badge — dùng chung cho thẻ Nhóm Quyền và ô tóm tắt
    // "quyền theo nhóm" ngay trong form User khi chọn 1 nhóm.
    function permsSummaryBadgesHtml(p) {
      const badges = [
        p.admin ? '<span class="bg-purple-100 text-purple-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">Admin</span>' : '',
        !p.admin && p.licenseManager ? '<span class="bg-brand-100 text-brand-700 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">🔑 Quản lý License</span>' : '',
        !p.admin && p.budgetManager ? '<span class="bg-teal-100 text-teal-700 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">💵 Quản lý Ngân sách</span>' : '',
        !p.admin && p.itAssetsManager ? '<span class="bg-sky-100 text-sky-700 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">🖥️ Quản lý CNTT</span>' : '',
        !p.admin && !p.licenseManager && p.licenseViewer ? '<span class="bg-brand-50 text-brand-600 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">🔎 Xem License</span>' : '',
        !p.admin && !p.budgetManager && p.budgetViewer ? '<span class="bg-teal-50 text-teal-600 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">🔎 Xem Ngân sách</span>' : '',
        !p.admin && !p.itAssetsManager && p.itAssetsViewer ? '<span class="bg-sky-50 text-sky-600 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">🔎 Xem CNTT</span>' : '',
        !p.admin && p.licenseApprover ? '<span class="bg-indigo-100 text-indigo-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">✅ Duyệt License</span>' : '',
        !p.admin && p.budgetApprover ? '<span class="bg-indigo-100 text-indigo-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">✅ Duyệt Ngân sách</span>' : '',
        // Quyền RIÊNG, độc lập với Admin — KHÔNG ẩn khi p.admin=true như các
        // badge khác ở trên (Admin không tự có quyền này), nên luôn hiện rõ
        // nếu được bật, kể cả với tài khoản Admin.
        p.licenseSelfApprove ? '<span class="bg-rose-100 text-rose-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">🔓 Tự duyệt đính chính License</span>' : '',
        p.budgetSelfApprove ? '<span class="bg-rose-100 text-rose-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">🔓 Tự duyệt Ngân sách</span>' : '',
        p.uploadAll ? '<span class="bg-blue-100 text-blue-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">📤 Upload: Tất cả</span>' : (p.uploadDepts && p.uploadDepts.length ? `<span class="bg-blue-50 text-blue-700 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">📤 Upload: ${p.uploadDepts.length} PB</span>` : ''),
        p.viewDraftAll ? '<span class="bg-amber-100 text-amber-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">📝 Xem nháp: Tất cả</span>' : (p.viewDraftDepts && p.viewDraftDepts.length ? `<span class="bg-amber-50 text-amber-700 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">📝 Xem nháp: ${p.viewDraftDepts.length} PB</span>` : ''),
        p.viewApprovedAll ? '<span class="bg-emerald-100 text-emerald-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">✅ Xem duyệt: Tất cả</span>' : (p.viewApprovedDepts && p.viewApprovedDepts.length ? `<span class="bg-emerald-50 text-emerald-700 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">✅ Xem duyệt: ${p.viewApprovedDepts.length} PB</span>` : ''),
        p.viewPublishedAll ? '<span class="bg-purple-100 text-purple-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">📢 Xem phát hành: Tất cả</span>' : (p.viewPublishedDepts && p.viewPublishedDepts.length ? `<span class="bg-purple-50 text-purple-700 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">📢 Xem phát hành: ${p.viewPublishedDepts.length} PB</span>` : ''),
        p.downloadAll ? '<span class="bg-rose-100 text-rose-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">⬇️ Tải: Tất cả</span>' : (p.downloadDepts && p.downloadDepts.length ? `<span class="bg-rose-50 text-rose-700 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">⬇️ Tải: ${p.downloadDepts.length} PB</span>` : ''),
        !p.admin && p.contractManager ? '<span class="bg-orange-100 text-orange-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">📜 Quản lý Hợp đồng</span>' : '',
        !p.admin && !p.contractManager && p.contractCreator ? '<span class="bg-orange-50 text-orange-700 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">✍️ Tạo Hợp đồng</span>' : '',
        !p.admin && p.contractApprover ? '<span class="bg-indigo-100 text-indigo-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">✅ Duyệt Hợp đồng</span>' : '',
        p.contractSelfApprove ? '<span class="bg-rose-100 text-rose-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">🔓 Tự duyệt Hợp đồng</span>' : '',
        !p.admin && !p.contractManager && p.contractViewer ? '<span class="bg-orange-50 text-orange-600 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">🔎 Xem Hợp đồng</span>' : '',
        p.contractPrinter ? '<span class="bg-orange-50 text-orange-600 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">🖨️ In Hợp đồng</span>' : '',
        !p.admin && !p.contractManager && !p.contractViewer && p.contractDeptViewer ? '<span class="bg-teal-50 text-teal-700 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">🏢 Xem theo Phòng</span>' : '',
        !p.admin && !p.contractManager && !p.contractViewer && p.contractRelatedUnitViewer ? '<span class="bg-teal-50 text-teal-700 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">🔗 Xem Đơn vị liên quan</span>' : ''
      ].filter(Boolean).join('');
      return badges || '<span class="text-gray-400 text-[10px] italic">Không có quyền nào</span>';
    }

    // ============================================================
    // NHÓM QUYỀN (Permission Groups) — gom nhiều quyền thành 1 nhóm đặt tên,
    // gán cho nhiều user cùng lúc (users.permission_group_id). Đổi quyền của
    // nhóm áp dụng NGAY cho mọi thành viên (xem resolveUserPerms ở server.js).
    // CRUD qua REST riêng (không qua /api/sync/:table như bảng users).
    // ============================================================
    function renderPermissionGroupList() {
      const box = document.getElementById('permissionGroupList');
      if (!box) return;
      if (!DB.permissionGroups.length) {
        box.innerHTML = '<div class="text-xs text-gray-400 italic p-2 col-span-full">Chưa có nhóm quyền nào — bấm "+ Thêm Nhóm Quyền" để tạo.</div>';
        return;
      }
      box.innerHTML = DB.permissionGroups.map(g => {
        const memberCount = DB.users.filter(u => u.permissionGroupId === g.id).length;
        return `<div class="bg-white border rounded-lg p-3 space-y-1.5">
          <div class="flex justify-between items-start gap-2">
            <h4 class="font-bold text-sm text-gray-800">${escapeHtml(g.name)}</h4>
            <button ${dc('openGroupMembersModal', g.id)} class="text-[10px] text-blue-600 hover:underline font-semibold whitespace-nowrap" title="Xem danh sách thành viên">${memberCount} người 👁️</button>
          </div>
          <div class="flex flex-wrap gap-1">${permsSummaryBadgesHtml(g.perms || {})}</div>
          <div class="flex gap-1.5 pt-1 border-t text-xs">
            <button ${dc('openGroupAssignUsersModal', g.id)} class="text-emerald-700 hover:underline font-semibold">+ Thêm người dùng</button>
            <button ${dc('openPermissionGroupModal', g.id)} class="text-blue-600 hover:underline font-semibold">Sửa</button>
            <button ${dc('deletePermissionGroup', g.id)} class="text-red-600 hover:underline font-semibold">Xóa</button>
          </div>
        </div>`;
      }).join('');
    }

    // Xem danh sách thành viên hiện tại của 1 Nhóm Quyền — trước đây chỉ hiện
    // được SỐ LƯỢNG ("N người") trên thẻ nhóm, không có chỗ xem/gỡ AI đang ở
    // trong đó (phải tự dò trong bảng người dùng bên dưới). Cho gỡ thẳng khỏi
    // nhóm ngay tại đây (chỉ xóa permissionGroupId, không đụng perms riêng
    // hay xóa tài khoản) để khỏi phải tìm lại đúng user đó trong bảng dài.
    let groupMembersModalGroupId = null;
    function openGroupMembersModal(groupId) {
      groupMembersModalGroupId = groupId;
      const g = DB.permissionGroups.find(x => x.id === groupId);
      document.getElementById('groupMembersModalTitle').textContent = `👥 Thành viên nhóm "${g ? g.name : ''}"`;
      renderGroupMembersList();
      document.getElementById('groupMembersModal').classList.remove('hidden');
    }
    function closeGroupMembersModal() { document.getElementById('groupMembersModal').classList.add('hidden'); }
    function renderGroupMembersList() {
      const list = document.getElementById('groupMembersList');
      const members = DB.users.filter(u => u.permissionGroupId === groupMembersModalGroupId);
      list.innerHTML = members.length ? members.map(u => `
        <div class="flex items-center gap-2 px-2 py-1.5 rounded hover:bg-gray-50 text-xs">
          <span class="font-mono font-bold text-blue-900">${escapeHtml(u.username)}</span>
          <span class="font-semibold">${escapeHtml(u.name)}</span>
          <span class="text-gray-400">${escapeHtml(u.dept || '')}</span>
          <button ${dc('removeUserFromGroup', u.id)} class="ml-auto text-red-600 hover:underline font-semibold whitespace-nowrap">Gỡ khỏi nhóm</button>
        </div>`).join('') : '<p class="text-xs text-gray-400 italic text-center p-3">Nhóm này chưa có thành viên nào.</p>';
    }
    async function removeUserFromGroup(userId) {
      const u = DB.users.find(x => x.id === userId);
      if (!u) return;
      const ok = await showConfirm({ title: 'Gỡ khỏi nhóm', message: `Gỡ "${u.name}" (${u.username}) khỏi nhóm quyền này? Tài khoản vẫn giữ nguyên, chỉ không còn áp dụng quyền theo nhóm nữa.` });
      if (!ok) return;
      const prevUsers = DB.users;
      DB.users = DB.users.map(x => x.id === userId ? { ...x, permissionGroupId: null } : x);
      const okSync = await syncStorage('users');
      if (!okSync) { DB.users = prevUsers; return; }
      showToast(`Đã gỡ "${u.name}" khỏi nhóm.`, 'success');
      renderGroupMembersList();
      renderPermissionGroupList();
    }

    function openPermissionGroupModal(editId) {
      document.getElementById('editGroupId').value = editId || '';
      const g = editId ? DB.permissionGroups.find(g => g.id === editId) : null;
      document.getElementById('permissionGroupModalTitle').textContent = editId ? 'Sửa Nhóm Quyền' : '🏷️ Thêm Nhóm Quyền';
      document.getElementById('gName').value = g ? g.name : '';
      const p = g ? (g.perms || {}) : {};
      document.getElementById('gAdmin').checked = !!p.admin;
      document.getElementById('gLicenseManager').checked = !!p.licenseManager;
      document.getElementById('gBudgetManager').checked = !!p.budgetManager;
      document.getElementById('gItAssetsManager').checked = !!p.itAssetsManager;
      document.getElementById('gLicenseViewer').checked = !!p.licenseViewer;
      document.getElementById('gBudgetViewer').checked = !!p.budgetViewer;
      document.getElementById('gItAssetsViewer').checked = !!p.itAssetsViewer;
      document.getElementById('gLicenseApprover').checked = !!p.licenseApprover;
      document.getElementById('gLicenseSelfApprove').checked = !!p.licenseSelfApprove;
      document.getElementById('gBudgetApprover').checked = !!p.budgetApprover;
      document.getElementById('gBudgetSelfApprove').checked = !!p.budgetSelfApprove;

      document.getElementById('gUploadAll').checked = !!p.uploadAll;
      document.querySelectorAll('.gUploadDept').forEach(cb => cb.checked = p.uploadDepts ? p.uploadDepts.includes(cb.value) : false);
      toggleScopeGroup('gUploadAll', 'gUploadDept');

      document.getElementById('gViewDraftAll').checked = !!p.viewDraftAll;
      document.querySelectorAll('.gViewDraftDept').forEach(cb => cb.checked = p.viewDraftDepts ? p.viewDraftDepts.includes(cb.value) : false);
      toggleScopeGroup('gViewDraftAll', 'gViewDraftDept');

      document.getElementById('gViewApprovedAll').checked = !!p.viewApprovedAll;
      document.querySelectorAll('.gViewApprovedDept').forEach(cb => cb.checked = p.viewApprovedDepts ? p.viewApprovedDepts.includes(cb.value) : false);
      toggleScopeGroup('gViewApprovedAll', 'gViewApprovedDept');
      document.getElementById('gViewPublishedAll').checked = !!p.viewPublishedAll;
      document.querySelectorAll('.gViewPublishedDept').forEach(cb => cb.checked = p.viewPublishedDepts ? p.viewPublishedDepts.includes(cb.value) : false);
      toggleScopeGroup('gViewPublishedAll', 'gViewPublishedDept');

      document.getElementById('gDownloadAll').checked = !!p.downloadAll;
      document.querySelectorAll('.gDownloadDept').forEach(cb => cb.checked = p.downloadDepts ? p.downloadDepts.includes(cb.value) : false);
      toggleScopeGroup('gDownloadAll', 'gDownloadDept');

      document.getElementById('gContractManager').checked = !!p.contractManager;
      document.getElementById('gContractCreator').checked = !!p.contractCreator;
      document.getElementById('gContractApprover').checked = !!p.contractApprover;
      document.getElementById('gContractSelfApprove').checked = !!p.contractSelfApprove;
      document.getElementById('gContractViewer').checked = !!p.contractViewer;
      document.getElementById('gContractDownloader').checked = !!p.contractDownloader;
      document.getElementById('gContractPrinter').checked = !!p.contractPrinter;
      document.getElementById('gContractDeptViewer').checked = !!p.contractDeptViewer;
      document.getElementById('gContractRelatedUnitViewer').checked = !!p.contractRelatedUnitViewer;
      document.getElementById('gContractCatalogManager').checked = !!p.contractCatalogManager;
      document.getElementById('gContractRelatedUnitManager').checked = !!p.contractRelatedUnitManager;
      document.getElementById('gContractCompanyAll').checked = !!p.contractCompanyAll;
      document.querySelectorAll('.gContractCompany').forEach(cb => cb.checked = p.contractCompanies ? p.contractCompanies.includes(Number(cb.value)) : false);
      toggleScopeGroup('gContractCompanyAll', 'gContractCompany');
      document.getElementById('gContractDeptAll').checked = !!p.contractDeptAll;
      document.querySelectorAll('.gContractDept').forEach(cb => cb.checked = p.contractDepts ? p.contractDepts.includes(cb.value) : false);
      toggleScopeGroup('gContractDeptAll', 'gContractDept');

      switchSubTab('groupPerms', 'admin');
      refreshSubTabCounts();
      openLicenseModal('permissionGroupModal');
    }

    async function savePermissionGroup() {
      const editId = document.getElementById('editGroupId').value;
      const name = document.getElementById('gName').value.trim();
      if (!name) return showToast('Vui lòng nhập tên nhóm quyền.', 'warning');
      const perms = {
        admin: document.getElementById('gAdmin').checked,
        licenseManager: document.getElementById('gLicenseManager').checked,
        budgetManager: document.getElementById('gBudgetManager').checked,
        itAssetsManager: document.getElementById('gItAssetsManager').checked,
        licenseViewer: document.getElementById('gLicenseViewer').checked,
        budgetViewer: document.getElementById('gBudgetViewer').checked,
        itAssetsViewer: document.getElementById('gItAssetsViewer').checked,
        licenseApprover: document.getElementById('gLicenseApprover').checked,
        licenseSelfApprove: document.getElementById('gLicenseSelfApprove').checked,
        budgetApprover: document.getElementById('gBudgetApprover').checked,
        budgetSelfApprove: document.getElementById('gBudgetSelfApprove').checked,
        uploadAll: document.getElementById('gUploadAll').checked,
        uploadDepts: Array.from(document.querySelectorAll('.gUploadDept:checked')).map(c => c.value),
        viewDraftAll: document.getElementById('gViewDraftAll').checked,
        viewDraftDepts: Array.from(document.querySelectorAll('.gViewDraftDept:checked')).map(c => c.value),
        viewApprovedAll: document.getElementById('gViewApprovedAll').checked,
        viewApprovedDepts: Array.from(document.querySelectorAll('.gViewApprovedDept:checked')).map(c => c.value),
        viewPublishedAll: document.getElementById('gViewPublishedAll').checked,
        viewPublishedDepts: Array.from(document.querySelectorAll('.gViewPublishedDept:checked')).map(c => c.value),
        downloadAll: document.getElementById('gDownloadAll').checked,
        downloadDepts: Array.from(document.querySelectorAll('.gDownloadDept:checked')).map(c => c.value),
        contractManager: document.getElementById('gContractManager').checked,
        contractCreator: document.getElementById('gContractCreator').checked,
        contractApprover: document.getElementById('gContractApprover').checked,
        contractSelfApprove: document.getElementById('gContractSelfApprove').checked,
        contractViewer: document.getElementById('gContractViewer').checked,
        contractDownloader: document.getElementById('gContractDownloader').checked,
        contractPrinter: document.getElementById('gContractPrinter').checked,
        contractDeptViewer: document.getElementById('gContractDeptViewer').checked,
        contractRelatedUnitViewer: document.getElementById('gContractRelatedUnitViewer').checked,
        contractCatalogManager: document.getElementById('gContractCatalogManager').checked,
        contractRelatedUnitManager: document.getElementById('gContractRelatedUnitManager').checked,
        contractCompanyAll: document.getElementById('gContractCompanyAll').checked,
        contractCompanies: Array.from(document.querySelectorAll('.gContractCompany:checked')).map(c => Number(c.value)),
        contractDeptAll: document.getElementById('gContractDeptAll').checked,
        contractDepts: Array.from(document.querySelectorAll('.gContractDept:checked')).map(c => c.value)
      };
      try {
        if (editId) {
          await apiFetch(`/api/permission-groups/${editId}`, { method: 'PUT', body: JSON.stringify({ name, perms }) });
        } else {
          await apiFetch('/api/permission-groups', { method: 'POST', body: JSON.stringify({ name, perms }) });
        }
        await loadBootstrapData();
        closeLicenseModal('permissionGroupModal');
        populatePermissionGroupSelect();
        renderPermissionGroupList();
        renderUsers();
        onUserGroupChange();
        showToast('Đã lưu nhóm quyền.', 'success');
      } catch (err) { showToast(err.message, 'danger'); }
    }

    async function deletePermissionGroup(id) {
      const g = DB.permissionGroups.find(g => g.id === id);
      if (!g) return;
      const memberCount = DB.users.filter(u => u.permissionGroupId === id).length;
      if (memberCount > 0) return showToast(`Không thể xóa — nhóm "${g.name}" vẫn còn ${memberCount} người dùng.`, 'warning');
      const ok = await showConfirm({ title: 'Xóa Nhóm Quyền', message: `Xóa nhóm quyền "${g.name}"?`, danger: true, confirmText: 'Xóa' });
      if (!ok) return;
      try {
        await apiFetch(`/api/permission-groups/${id}`, { method: 'DELETE' });
        await loadBootstrapData();
        populatePermissionGroupSelect();
        renderPermissionGroupList();
        showToast('Đã xóa nhóm quyền.', 'success');
      } catch (err) { showToast(err.message, 'danger'); }
    }

    // Khi chọn/bỏ chọn Nhóm quyền trong form User: ẩn hẳn bộ ô quyền riêng
    // (nhóm là nguồn duy nhất khi đã gán) và hiện tóm tắt quyền của nhóm đó.
    // Nhắc ngay khi bật 1 trong 3 quyền "...theo phòng" mà chưa chọn Phạm vi
    // Ngân sách (mục 8) — chặn thật sự vẫn nằm ở saveUser(), đây chỉ là gợi ý
    // sớm cho người dùng, không có checkbox nào bị bỏ tick.
    function onBudgetDeptPermChange() {
      const anyChecked = document.getElementById('pBudgetDeptTransfer').checked
        || document.getElementById('pBudgetDeptViewer').checked
        || document.getElementById('pBudgetDeptReportViewer').checked
        || document.getElementById('pBudgetSubmitProposal').checked
        || document.getElementById('pBudgetSubmitApproved').checked;
      if (anyChecked && !getScopePayload('userBudget').scopeId) {
        showToast('Nhớ chọn Phạm vi Ngân sách (mục 8) cho quyền "...theo phòng"/"Gửi phê duyệt..." vừa bật!', 'warning');
      }
    }

    function onUserGroupChange() {
      const groupId = Number(document.getElementById('uPermissionGroupId').value) || null;
      document.getElementById('userIndividualPermsWrap').classList.toggle('hidden', !!groupId);
      // Đã gán nhóm thì chỉ còn mục Phạm vi là chỉnh được — ẩn luôn 3 tab quyền riêng.
      document.querySelectorAll('[data-subtab-bar="userPerms"] [data-subtab]').forEach(btn => btn.classList.toggle('hidden', !!groupId && btn.dataset.subtab !== 'scope'));
      if (groupId) switchSubTab('userPerms', 'scope');
      else if (activeSubTab('userPerms') === 'scope') switchSubTab('userPerms', 'admin');
      const summaryBox = document.getElementById('uGroupPermsSummary');
      if (groupId) {
        const g = DB.permissionGroups.find(g => g.id === groupId);
        summaryBox.classList.remove('hidden');
        summaryBox.innerHTML = g ? permsSummaryBadgesHtml(g.perms || {}) : '';
      } else {
        summaryBox.classList.add('hidden');
        summaryBox.innerHTML = '';
      }
    }

    // "+ Thêm người dùng" ngay trên 1 Nhóm Quyền — bật hộp tìm kiếm + chọn
    // nhiều (multi-select) user ĐÃ CÓ SẴN để gán thẳng vào nhóm (phản hồi
    // người dùng: trước đây bấm vào lại mở form TẠO USER MỚI, không phải
    // thứ cần dùng khi muốn gán nhanh nhiều user đã tồn tại vào 1 nhóm).
    // Chỉ set permissionGroupId — KHÔNG đụng tới perms riêng của user (khác
    // với lưu từ form Sửa User, vốn ghi đè perms về rỗng khi chọn nhóm) nên
    // an toàn tuyệt đối với quyền Admin hay bất kỳ quyền riêng nào khác.
    let groupAssignSelectedIds = new Set();
    function openGroupAssignUsersModal(groupId) {
      const g = DB.permissionGroups.find(x => x.id === groupId);
      document.getElementById('groupAssignGroupId').value = groupId;
      document.getElementById('groupAssignModalTitle').textContent = `+ Thêm người dùng vào nhóm "${g ? g.name : ''}"`;
      document.getElementById('groupAssignUserSearch').value = '';
      groupAssignSelectedIds = new Set();
      renderGroupAssignUserList();
      document.getElementById('groupAssignUsersModal').classList.remove('hidden');
    }
    function closeGroupAssignUsersModal() { document.getElementById('groupAssignUsersModal').classList.add('hidden'); }
    function onGroupAssignSearchInput() { renderGroupAssignUserList(); }
    function renderGroupAssignUserList() {
      const groupId = Number(document.getElementById('groupAssignGroupId').value);
      const search = document.getElementById('groupAssignUserSearch').value.trim().toLowerCase();
      const list = document.getElementById('groupAssignUserList');
      let users = DB.users.filter(u => u.permissionGroupId !== groupId);
      if (search) users = users.filter(u => `${u.username} ${u.name}`.toLowerCase().includes(search));
      list.innerHTML = users.length ? users.map(u => {
        const otherGroup = u.permissionGroupId ? DB.permissionGroups.find(g => g.id === u.permissionGroupId) : null;
        return `
        <label class="flex items-center gap-2 px-2 py-1.5 rounded hover:bg-gray-50 cursor-pointer text-xs">
          <input type="checkbox" ${dchg('toggleGroupAssignUserSelect', u.id, LIVE_CHECKED)} ${groupAssignSelectedIds.has(u.id) ? 'checked' : ''}>
          <span class="font-mono font-bold text-blue-900">${escapeHtml(u.username)}</span>
          <span class="font-semibold">${escapeHtml(u.name)}</span>
          <span class="text-gray-400">${escapeHtml(u.dept || '')}</span>
          ${otherGroup ? `<span class="text-amber-600 text-[10px] ml-auto whitespace-nowrap">⚠️ đang ở nhóm "${escapeHtml(otherGroup.name)}"</span>` : ''}
        </label>`;
      }).join('') : '<p class="text-xs text-gray-400 italic text-center p-3">Không tìm thấy người dùng nào.</p>';
    }
    function toggleGroupAssignUserSelect(id, checked) {
      id = Number(id);
      if (checked) groupAssignSelectedIds.add(id); else groupAssignSelectedIds.delete(id);
      document.getElementById('groupAssignSelectedCount').textContent = `Đã chọn: ${groupAssignSelectedIds.size} người`;
    }
    async function confirmGroupAssignUsers() {
      const groupId = Number(document.getElementById('groupAssignGroupId').value);
      if (groupAssignSelectedIds.size === 0) return showToast('Chưa chọn người dùng nào.', 'warning');
      const prevUsers = DB.users;
      DB.users = DB.users.map(u => groupAssignSelectedIds.has(u.id) ? { ...u, permissionGroupId: groupId } : u);
      const ok = await syncStorage('users');
      if (!ok) { DB.users = prevUsers; return; }
      const count = groupAssignSelectedIds.size;
      logSystemAction('USER_MGM', 'ASSIGN_GROUP', `Gán ${count} người dùng vào nhóm quyền (id=${groupId})`, 'SUCCESS');
      showToast(`Đã gán ${count} người dùng vào nhóm.`, 'success');
      closeGroupAssignUsersModal();
      renderUsers();
      renderPermissionGroupList();
    }

    let pendingNewUsers = [];

    function generateRandomPassword() {
      const bytes = new Uint8Array(24);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, b => b.toString(36).padStart(2, '0')).join('');
    }

    function toggleUseAdAuth() {
      const useAd = document.getElementById('uUseAd').checked;
      const passInput = document.getElementById('uPassword');
      const passHint = document.getElementById('uPasswordHint');
      const lookupBtn = document.getElementById('btnAdLookup');
      passInput.required = !useAd;
      passInput.disabled = useAd;
      passInput.placeholder = useAd ? 'Mật khẩu do AD xác thực' : '******';
      if (useAd) passInput.value = '';
      passHint.textContent = useAd
        ? 'Tài khoản này đăng nhập bằng mật khẩu AD/LDAP của chính người dùng — không cần đặt mật khẩu ở đây.'
        : 'Khi sửa tài khoản: để trống nếu muốn giữ nguyên mật khẩu hiện tại.';
      lookupBtn.classList.toggle('hidden', !useAd);
      if (useAd && document.getElementById('uUsername').value.trim()) {
        lookupAdAccountForUser();
      }
    }

    async function lookupAdAccountForUser() {
      const username = document.getElementById('uUsername').value.trim();
      if (!username) return showToast('Vui lòng nhập tên đăng nhập trước khi tra cứu AD!', 'warning');
      try {
        const data = await apiFetch(`/api/users/ad-lookup?username=${encodeURIComponent(username)}`);
        if (!data.found) {
          return showToast(`Không tìm thấy [${username}] trong danh sách AD đã đồng bộ. Kiểm tra lại tên đăng nhập hoặc chạy đồng bộ AD trước.`, 'warning');
        }
        if (data.fullName) document.getElementById('uFullName').value = data.fullName;
        if (data.email) document.getElementById('uEmail').value = data.email;
        showToast(`Đã điền thông tin từ AD cho [${username}]. Vui lòng kiểm tra lại Phòng ban trước khi lưu.`, 'success');
      } catch (e) {
        showToast(e.message || 'Không tra cứu được thông tin AD.', 'danger');
      }
    }

    // Khi đang bật "Xác thực bằng tài khoản AD", tự động tra cứu ngay khi rời
    // khỏi ô Tên đăng nhập (không cần bấm nút) — chỉ những trường AD trả về
    // (Họ tên/Email) mới được điền tự động, các trường khác (SĐT, Phòng ban)
    // vẫn để Admin tự điền như bình thường.
    async function onUsernameChangeForAd() {
      if (!document.getElementById('uUseAd').checked) return;
      if (!document.getElementById('uUsername').value.trim()) return;
      await lookupAdAccountForUser();
    }

    async function saveUser(e) {
      e.preventDefault();
      const editId = document.getElementById('editUserId').value;
      const username = document.getElementById('uUsername').value.trim();
      const useAd = document.getElementById('uUseAd').checked;
      let pass = document.getElementById('uPassword').value.trim();
      const name = document.getElementById('uFullName').value.trim();
      const email = document.getElementById('uEmail').value.trim();
      const phone = document.getElementById('uPhone').value.trim();
      const dept = document.getElementById('uDept').value;

      if (!editId && !pass) {
        if (useAd) {
          pass = generateRandomPassword();
        } else {
          return showToast('Vui lòng nhập mật khẩu cho tài khoản mới!', 'warning');
        }
      }
      if (pass && pass.length < 6) return showToast('Mật khẩu phải có ít nhất 6 ký tự!', 'warning');

      const userScope = getScopePayload('user');
      // Ô còn thiếu có thể đang nằm ở tab khác — mở đúng tab trước khi báo.
      const warnScope = msg => { switchSubTab('userPerms', 'scope'); showToast(msg, 'warning'); };
      if (userScope.scopeType && !userScope.scopeId) return warnScope('Vui lòng chọn công ty/đơn vị cho phạm vi tự phục vụ!');
      const userBudgetScope = getScopePayload('userBudget');
      if (userBudgetScope.scopeType && !userBudgetScope.scopeId) return warnScope('Vui lòng chọn công ty/đơn vị cho phạm vi Ngân sách!');

      // 5 quyền "...theo phòng"/"Gửi phê duyệt..." chỉ có ý nghĩa khi gán đúng
      // Phạm vi Ngân sách (không gán nhóm quyền — nhóm không mang được phạm
      // vi, xem nhánh perms bên dưới) — bắt buộc chọn phạm vi, không cho để trống.
      const permissionGroupIdCheck = document.getElementById('uPermissionGroupId').value;
      if (!permissionGroupIdCheck) {
        const hasDeptPerm = document.getElementById('pBudgetDeptTransfer').checked
          || document.getElementById('pBudgetDeptViewer').checked
          || document.getElementById('pBudgetDeptReportViewer').checked
          || document.getElementById('pBudgetSubmitProposal').checked
          || document.getElementById('pBudgetSubmitApproved').checked;
        if (hasDeptPerm && !userBudgetScope.scopeId) {
          return warnScope('Vui lòng chọn Phạm vi Ngân sách (mục 8) khi bật 1 trong các quyền "...theo phòng"/"Gửi phê duyệt..."!');
        }
      }

      // Nếu có gán Nhóm quyền, quyền hiệu lực của user LUÔN lấy từ nhóm (xem
      // resolveUserPerms ở server.js) — các ô quyền riêng bên dưới bị ẩn nên
      // không đọc nữa, gửi perms rỗng (chỉ giữ lại Phạm vi tự phục vụ + Phạm
      // vi Ngân sách, đều là khái niệm riêng của từng user, không thuộc bộ
      // quyền của nhóm). RIÊNG "admin" vẫn phải giữ lại (dù ô đang ẩn, giá trị
      // checkbox vẫn đúng vì editUser() set trước khi gọi onUserGroupChange)
      // — phản hồi người dùng: gán Nhóm quyền cho 1 Admin không được tự làm
      // mất quyền Admin của họ (server cũng tự cộng lại nếu thiếu, xem
      // resolveUserPerms, nhưng vẫn lưu đúng ở đây để không mất dữ liệu khi
      // sau này đổi/gỡ Nhóm quyền).
      const permissionGroupId = document.getElementById('uPermissionGroupId').value ? Number(document.getElementById('uPermissionGroupId').value) : null;
      const perms = permissionGroupId ? {
        admin: document.getElementById('pAdmin').checked,
        licenseScopeType: userScope.scopeType, licenseScopeId: userScope.scopeId,
        budgetScopeType: userBudgetScope.scopeType, budgetScopeId: userBudgetScope.scopeId
      } : {
        admin: document.getElementById('pAdmin').checked,
        licenseManager: document.getElementById('pLicenseManager').checked,
        budgetManager: document.getElementById('pBudgetManager').checked,
        itAssetsManager: document.getElementById('pItAssetsManager').checked,
        licenseViewer: document.getElementById('pLicenseViewer').checked,
        budgetViewer: document.getElementById('pBudgetViewer').checked,
        itAssetsViewer: document.getElementById('pItAssetsViewer').checked,
        licenseApprover: document.getElementById('pLicenseApprover').checked,
        licenseSelfApprove: document.getElementById('pLicenseSelfApprove').checked,
        budgetApprover: document.getElementById('pBudgetApprover').checked,
        budgetSelfApprove: document.getElementById('pBudgetSelfApprove').checked,
        budgetDeptTransfer: document.getElementById('pBudgetDeptTransfer').checked,
        budgetDeptViewer: document.getElementById('pBudgetDeptViewer').checked,
        budgetDeptReportViewer: document.getElementById('pBudgetDeptReportViewer').checked,
        budgetSubmitProposal: document.getElementById('pBudgetSubmitProposal').checked,
        budgetSubmitApproved: document.getElementById('pBudgetSubmitApproved').checked,
        uploadAll: document.getElementById('pUploadAll').checked,
        uploadDepts: Array.from(document.querySelectorAll('.pUploadDept:checked')).map(c => c.value),
        viewDraftAll: document.getElementById('pViewDraftAll').checked,
        viewDraftDepts: Array.from(document.querySelectorAll('.pViewDraftDept:checked')).map(c => c.value),
        viewApprovedAll: document.getElementById('pViewApprovedAll').checked,
        viewApprovedDepts: Array.from(document.querySelectorAll('.pViewApprovedDept:checked')).map(c => c.value),
        viewPublishedAll: document.getElementById('pViewPublishedAll').checked,
        viewPublishedDepts: Array.from(document.querySelectorAll('.pViewPublishedDept:checked')).map(c => c.value),
        downloadAll: document.getElementById('pDownloadAll').checked,
        downloadDepts: Array.from(document.querySelectorAll('.pDownloadDept:checked')).map(c => c.value),
        contractManager: document.getElementById('pContractManager').checked,
        contractCreator: document.getElementById('pContractCreator').checked,
        contractApprover: document.getElementById('pContractApprover').checked,
        contractSelfApprove: document.getElementById('pContractSelfApprove').checked,
        contractViewer: document.getElementById('pContractViewer').checked,
        contractDownloader: document.getElementById('pContractDownloader').checked,
        contractPrinter: document.getElementById('pContractPrinter').checked,
        contractDeptViewer: document.getElementById('pContractDeptViewer').checked,
        contractRelatedUnitViewer: document.getElementById('pContractRelatedUnitViewer').checked,
        contractCatalogManager: document.getElementById('pContractCatalogManager').checked,
        contractRelatedUnitManager: document.getElementById('pContractRelatedUnitManager').checked,
        contractCompanyAll: document.getElementById('pContractCompanyAll').checked,
        contractCompanies: Array.from(document.querySelectorAll('.pContractCompany:checked')).map(c => Number(c.value)),
        contractDeptAll: document.getElementById('pContractDeptAll').checked,
        contractDepts: Array.from(document.querySelectorAll('.pContractDept:checked')).map(c => c.value),
        licenseScopeType: userScope.scopeType,
        licenseScopeId: userScope.scopeId,
        budgetScopeType: userBudgetScope.scopeType,
        budgetScopeId: userBudgetScope.scopeId
      };

      if (editId) {
        // Sửa user đã tồn tại: lưu ngay lập tức như trước, không qua danh sách chờ.
        const idx = DB.users.findIndex(u => u.id == editId);
        if (idx === -1) return;
        const prevUsers = DB.users;
        const active = DB.users[idx].active !== false;
        DB.users = DB.users.map((u, i) => i === idx ? { id: Number(editId), username, pass, name, email, phone, dept, perms, permissionGroupId, active } : u);
        const ok = await syncStorage('users');
        if (!ok) { DB.users = prevUsers; return; }

        logSystemAction('USER_MGM', 'UPDATE_USER', `Cập nhật tài khoản và quyền hạn cho user: ${username}`, 'SUCCESS', username);
        showToast('Đã lưu thông tin người dùng & phân quyền!', 'success');
        resetUserForm();
        renderUsers();
        renderPermissionGroupList();
        switchSubTab('adminUsers', 'list');
      } else {
        // Tạo mới: chỉ thêm vào danh sách chờ, chưa gửi lên server — cho phép
        // thêm nhiều user liên tiếp rồi bấm "Lưu Tất Cả" một lần.
        if (DB.users.some(u => u.username === username) || pendingNewUsers.some(u => u.username === username)) {
          return showToast('Username đã tồn tại!', 'danger');
        }
        pendingNewUsers.push({ id: Date.now() + pendingNewUsers.length, username, pass, name, email, phone, dept, perms, permissionGroupId, active: true });
        resetUserForm();
        renderPendingUsers();
      }
    }

    function renderPendingUsers() {
      const box = document.getElementById('pendingUsersBox');
      const tbody = document.getElementById('pendingUsersTableBody');
      if (!box || !tbody) return;

      box.classList.toggle('hidden', pendingNewUsers.length === 0);
      document.getElementById('pendingUsersCount').innerText = pendingNewUsers.length;
      tbody.innerHTML = pendingNewUsers.map((u, idx) => `
        <tr class="hover:bg-gray-50">
          <td class="border p-2 font-bold font-mono text-blue-900">${escapeHtml(u.username)}</td>
          <td class="border p-2 font-semibold">${escapeHtml(u.name)}</td>
          <td class="border p-2">${escapeHtml(u.dept)}</td>
          <td class="border p-2 text-center">
            <button ${dc('removePendingUser', idx)} class="bg-red-600 text-white px-2 py-0.5 rounded font-bold">Xóa</button>
          </td>
        </tr>
      `).join('');
    }

    function removePendingUser(idx) {
      pendingNewUsers.splice(idx, 1);
      renderPendingUsers();
    }

    async function saveAllPendingUsers() {
      if (pendingNewUsers.length === 0) return;
      const prevUsers = DB.users;
      DB.users = [...DB.users, ...pendingNewUsers];
      const ok = await syncStorage('users');
      if (!ok) { DB.users = prevUsers; return; }

      const count = pendingNewUsers.length;
      pendingNewUsers.forEach(u => logSystemAction('USER_MGM', 'CREATE_USER', `Tạo mới tài khoản user: ${u.username}`, 'SUCCESS', u.username));
      pendingNewUsers = [];
      showToast(`Đã lưu ${count} tài khoản người dùng mới!`, 'success');
      renderPendingUsers();
      renderUsers();
      renderPermissionGroupList();
      switchSubTab('adminUsers', 'list');
    }

    function editUser(id) {
      const u = DB.users.find(item => item.id == id);
      if (!u) return;

      document.getElementById('editUserId').value = u.id;
      document.getElementById('uUsername').value = u.username;
      document.getElementById('uPassword').value = '';
      document.getElementById('uPassword').required = false;
      document.getElementById('uFullName').value = u.name;
      document.getElementById('uEmail').value = u.email || '';
      document.getElementById('uPhone').value = u.phone || '';
      document.getElementById('uDept').value = u.dept;
      document.getElementById('btnSaveUser').innerText = 'Cập Nhật User';

      document.getElementById('uPermissionGroupId').value = u.permissionGroupId || '';
      onUserGroupChange();

      const p = u.perms || {};
      document.getElementById('pAdmin').checked = !!p.admin;
      document.getElementById('pLicenseManager').checked = !!p.licenseManager;
      document.getElementById('pBudgetManager').checked = !!p.budgetManager;
      document.getElementById('pItAssetsManager').checked = !!p.itAssetsManager;
      document.getElementById('pLicenseViewer').checked = !!p.licenseViewer;
      document.getElementById('pBudgetViewer').checked = !!p.budgetViewer;
      document.getElementById('pItAssetsViewer').checked = !!p.itAssetsViewer;
      document.getElementById('pLicenseApprover').checked = !!p.licenseApprover;
      document.getElementById('pLicenseSelfApprove').checked = !!p.licenseSelfApprove;
      document.getElementById('pBudgetApprover').checked = !!p.budgetApprover;
      document.getElementById('pBudgetSelfApprove').checked = !!p.budgetSelfApprove;
      document.getElementById('pBudgetDeptTransfer').checked = !!p.budgetDeptTransfer;
      document.getElementById('pBudgetDeptViewer').checked = !!p.budgetDeptViewer;
      document.getElementById('pBudgetDeptReportViewer').checked = !!p.budgetDeptReportViewer;
      document.getElementById('pBudgetSubmitProposal').checked = !!p.budgetSubmitProposal;
      document.getElementById('pBudgetSubmitApproved').checked = !!p.budgetSubmitApproved;

      document.getElementById('pUploadAll').checked = !!p.uploadAll;
      document.querySelectorAll('.pUploadDept').forEach(cb => cb.checked = p.uploadDepts ? p.uploadDepts.includes(cb.value) : false);
      toggleScopeGroup('pUploadAll', 'pUploadDept');

      document.getElementById('pViewDraftAll').checked = !!p.viewDraftAll;
      document.querySelectorAll('.pViewDraftDept').forEach(cb => cb.checked = p.viewDraftDepts ? p.viewDraftDepts.includes(cb.value) : false);
      toggleScopeGroup('pViewDraftAll', 'pViewDraftDept');

      document.getElementById('pViewApprovedAll').checked = !!p.viewApprovedAll;
      document.querySelectorAll('.pViewApprovedDept').forEach(cb => cb.checked = p.viewApprovedDepts ? p.viewApprovedDepts.includes(cb.value) : false);
      toggleScopeGroup('pViewApprovedAll', 'pViewApprovedDept');
      document.getElementById('pViewPublishedAll').checked = !!p.viewPublishedAll;
      document.querySelectorAll('.pViewPublishedDept').forEach(cb => cb.checked = p.viewPublishedDepts ? p.viewPublishedDepts.includes(cb.value) : false);
      toggleScopeGroup('pViewPublishedAll', 'pViewPublishedDept');

      document.getElementById('pDownloadAll').checked = !!p.downloadAll;
      document.querySelectorAll('.pDownloadDept').forEach(cb => cb.checked = p.downloadDepts ? p.downloadDepts.includes(cb.value) : false);
      toggleScopeGroup('pDownloadAll', 'pDownloadDept');

      document.getElementById('pContractManager').checked = !!p.contractManager;
      document.getElementById('pContractCreator').checked = !!p.contractCreator;
      document.getElementById('pContractApprover').checked = !!p.contractApprover;
      document.getElementById('pContractSelfApprove').checked = !!p.contractSelfApprove;
      document.getElementById('pContractViewer').checked = !!p.contractViewer;
      document.getElementById('pContractDownloader').checked = !!p.contractDownloader;
      document.getElementById('pContractPrinter').checked = !!p.contractPrinter;
      document.getElementById('pContractDeptViewer').checked = !!p.contractDeptViewer;
      document.getElementById('pContractRelatedUnitViewer').checked = !!p.contractRelatedUnitViewer;
      document.getElementById('pContractCatalogManager').checked = !!p.contractCatalogManager;
      document.getElementById('pContractRelatedUnitManager').checked = !!p.contractRelatedUnitManager;
      document.getElementById('pContractCompanyAll').checked = !!p.contractCompanyAll;
      document.querySelectorAll('.pContractCompany').forEach(cb => cb.checked = p.contractCompanies ? p.contractCompanies.includes(Number(cb.value)) : false);
      toggleScopeGroup('pContractCompanyAll', 'pContractCompany');
      document.getElementById('pContractDeptAll').checked = !!p.contractDeptAll;
      document.querySelectorAll('.pContractDept').forEach(cb => cb.checked = p.contractDepts ? p.contractDepts.includes(cb.value) : false);
      toggleScopeGroup('pContractDeptAll', 'pContractDept');

      populateScopePicker('user');
      document.getElementById('userScopeType').value = p.licenseScopeType || '';
      onScopeTypeChange('user');
      if (p.licenseScopeType === 'COMPANY') {
        document.getElementById('userScopeCompanyId').value = p.licenseScopeId || '';
      } else if (p.licenseScopeType === 'ORG_UNIT') {
        const unit = licenseDB.orgUnits.find(u => u.id === Number(p.licenseScopeId));
        if (unit) {
          document.getElementById('userScopeOrgUnitCompanyId').value = unit.companyId;
          onScopeOrgUnitCompanyChange('user');
          document.getElementById('userScopeOrgUnitId').value = p.licenseScopeId || '';
        }
      }

      populateScopePicker('userBudget');
      document.getElementById('userBudgetScopeType').value = p.budgetScopeType || '';
      onScopeTypeChange('userBudget');
      if (p.budgetScopeType === 'COMPANY') {
        document.getElementById('userBudgetScopeCompanyId').value = p.budgetScopeId || '';
      } else if (p.budgetScopeType === 'ORG_UNIT') {
        const unit = licenseDB.orgUnits.find(u => u.id === Number(p.budgetScopeId));
        if (unit) {
          document.getElementById('userBudgetScopeOrgUnitCompanyId').value = unit.companyId;
          onScopeOrgUnitCompanyChange('userBudget');
          document.getElementById('userBudgetScopeOrgUnitId').value = p.budgetScopeId || '';
        }
      }
      refreshSubTabCounts();
      // Mở tab chứa form Sửa rồi cuộn tới (phản hồi người dùng: bấm "Sửa" ở
      // cuối danh sách dài không thấy gì đổi vì form nằm tít trên đầu).
      switchSubTab('adminUsers', 'form');
      document.getElementById('uUsername').scrollIntoView({ behavior: 'smooth', block: 'center' });
    }

    async function deleteUser(id) {
      const u = DB.users.find(item => item.id == id);
      if (!u) return;
      if (u.username === 'admin') return showToast('Không thể xóa tài khoản Admin gốc!', 'danger');
      const ok = await showConfirm({ title: 'Xóa người dùng', message: `Bạn có chắc chắn muốn xóa user ${u.username}?`, danger: true, confirmText: 'Xóa' });
      if (!ok) return;

      const prevUsers = DB.users;
      DB.users = DB.users.filter(item => item.id != id);
      const syncOk = await syncStorage('users');
      if (!syncOk) { DB.users = prevUsers; return; }
      logSystemAction('USER_MGM', 'DELETE_USER', `Xóa tài khoản user: ${u.username}`, 'SUCCESS', u.username);
      showToast(`Đã xóa tài khoản ${u.username}.`, 'success');
      renderUsers();
      renderPermissionGroupList();
    }

    // Admin hỗ trợ gỡ 2FA cho 1 Admin KHÁC (không thể tự gỡ của chính mình —
    // server cũng chặn lại, xem POST /api/users/:id/2fa/reset). Sau khi gỡ,
    // tài khoản đó bị buộc đăng ký lại 2FA ngay ở lần đăng nhập kế tiếp.
    async function resetUserMfa(id, username) {
      const ok = await showConfirm({
        title: 'Gỡ xác thực hai yếu tố',
        message: `Gỡ xác thực hai yếu tố cho tài khoản Admin "${username}"? Tài khoản này sẽ phải đăng ký lại ngay ở lần đăng nhập kế tiếp.`,
        danger: true, confirmText: 'Gỡ 2FA'
      });
      if (!ok) return;
      try {
        await apiFetch(`/api/users/${id}/2fa/reset`, { method: 'POST' });
        showToast(`Đã gỡ xác thực hai yếu tố cho "${username}".`, 'success');
        await loadBootstrapData();
        renderUsers();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    async function toggleUserActive(id) {
      const idx = DB.users.findIndex(item => item.id == id);
      if (idx === -1) return;
      const u = DB.users[idx];

      if (u.username === 'admin') return showToast('Không thể khóa tài khoản Admin gốc!', 'danger');
      if (currentUser && String(u.id) === String(currentUser.id)) return showToast('Không thể tự khóa chính tài khoản đang đăng nhập!', 'danger');

      const nextActive = !(u.active !== false);
      const ok1 = await showConfirm({
        title: nextActive ? 'Kích hoạt tài khoản' : 'Khóa tài khoản',
        message: nextActive
          ? `Kích hoạt lại tài khoản ${u.username}?`
          : `Khóa tài khoản ${u.username}? Người này sẽ không thể đăng nhập cho đến khi được kích hoạt lại.`,
        danger: !nextActive, confirmText: nextActive ? 'Kích Hoạt' : 'Khóa'
      });
      if (!ok1) return;

      DB.users[idx] = { ...u, active: nextActive };
      const ok = await syncStorage('users');
      if (!ok) {
        DB.users[idx] = u; // rollback nếu server từ chối
        return;
      }
      logSystemAction('USER_MGM', nextActive ? 'ACTIVATE_USER' : 'LOCK_USER', `${nextActive ? 'Kích hoạt' : 'Khóa'} tài khoản user: ${u.username}`, 'SUCCESS', u.username);
      showToast(`Đã ${nextActive ? 'kích hoạt' : 'khóa'} tài khoản ${u.username}.`, 'success');
      renderUsers();
    }

    function resetUserForm() {
      document.getElementById('editUserId').value = '';
      document.getElementById('uUsername').value = '';
      document.getElementById('uPassword').value = '';
      document.getElementById('uPassword').required = true;
      document.getElementById('uUseAd').checked = false;
      toggleUseAdAuth();
      document.getElementById('uFullName').value = '';
      document.getElementById('uEmail').value = '';
      document.getElementById('uPhone').value = '';
      document.getElementById('uPermissionGroupId').value = '';
      onUserGroupChange();
      document.getElementById('pAdmin').checked = false;
      document.getElementById('pLicenseManager').checked = false;
      document.getElementById('pBudgetManager').checked = false;
      document.getElementById('pItAssetsManager').checked = false;
      document.getElementById('pLicenseViewer').checked = false;
      document.getElementById('pBudgetViewer').checked = false;
      document.getElementById('pItAssetsViewer').checked = false;
      document.getElementById('pLicenseApprover').checked = false;
      document.getElementById('pLicenseSelfApprove').checked = false;
      document.getElementById('pBudgetApprover').checked = false;
      document.getElementById('pBudgetSelfApprove').checked = false;
      document.getElementById('pBudgetDeptTransfer').checked = false;
      document.getElementById('pBudgetDeptViewer').checked = false;
      document.getElementById('pBudgetDeptReportViewer').checked = false;
      document.getElementById('pBudgetSubmitProposal').checked = false;
      document.getElementById('pBudgetSubmitApproved').checked = false;
      document.getElementById('btnSaveUser').innerText = '+ Thêm Vào Danh Sách';

      // (FIX) Bỏ tick TOÀN BỘ ô quyền riêng — trước đây liệt kê tay từng ô nên
      // sót quyền Hợp đồng & Bảo lãnh và "Xem Phát hành": sửa 1 user có các
      // quyền này rồi thêm user mới thì user mới bị cấp nhầm theo.
      document.querySelectorAll('#userIndividualPermsWrap input[type="checkbox"]').forEach(cb => { cb.checked = false; cb.disabled = false; });

      // (FIX) Trước đây chỉ reset select "Phạm vi tự phục vụ" khi
      // licenseDB.loaded === true (populateScopePicker vừa reset về "-- Không
      // có phạm vi --" vừa nạp lại danh sách công ty/đơn vị) — nếu module
      // License CHƯA từng tải trong phiên này, hoặc licenseDB.loaded vừa bị
      // đặt lại false bởi 1 thao tác License khác (rất nhiều nơi làm vậy để
      // buộc tải lại dữ liệu mới), điều kiện này bị bỏ qua HOÀN TOÀN — select
      // loại phạm vi (COMPANY/ORG_UNIT) giữ nguyên giá trị còn sót lại từ lần
      // sửa user TRƯỚC đó. Hệ quả: sửa 1 user khác (VD chỉ đổi Phòng ban) mà
      // không hề đụng tới mục "Phạm vi tự phục vụ" vẫn bị chặn lưu vì
      // getScopePayload() đọc thấy scopeType cũ còn đó nhưng scopeId rỗng
      // (dropdown công ty/đơn vị tương ứng đã bị populateScopePicker xóa hết
      // lựa chọn ở lần trước). Luôn reset đúng select loại phạm vi + ẩn 2
      // khối con trước, bất kể licenseDB đã tải hay chưa; chỉ phần nạp lại
      // DANH SÁCH công ty/đơn vị (cần dữ liệu licenseDB) mới phụ thuộc điều
      // kiện loaded.
      document.getElementById('userScopeType').value = '';
      onScopeTypeChange('user');
      if (licenseDB.loaded) populateScopePicker('user');
      document.getElementById('userBudgetScopeType').value = '';
      onScopeTypeChange('userBudget');
      if (licenseDB.loaded) populateScopePicker('userBudget');
      refreshSubTabCounts();
    }
    function startCreateUser() {
      resetUserForm();
      switchSubTab('adminUsers', 'form');
    }
    function cancelUserForm() {
      resetUserForm();
      switchSubTab('adminUsers', 'list');
    }

    function renderUsers() {
      const tbody = document.getElementById('userTableBody');
      if (!tbody) return;

      const pageItems = paginateSlice('userTable', DB.users);
      tbody.innerHTML = pageItems.map(u => {
        const p = resolveDisplayPerms(u);
        const group = u.permissionGroupId ? DB.permissionGroups.find(g => g.id === u.permissionGroupId) : null;
        const scopeLabel = roundScopeLabel({ scopeType: p.licenseScopeType, scopeId: p.licenseScopeId });
        const budgetScopeLabel = roundScopeLabel({ scopeType: p.budgetScopeType, scopeId: p.budgetScopeId });
        const permTags = [
          group ? `<span class="bg-indigo-100 text-indigo-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">🏷️ Nhóm: ${escapeHtml(group.name)}</span>` : '',
          p.admin ? '<span class="bg-purple-100 text-purple-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">Admin</span>' : '',
          !p.admin && p.licenseManager ? '<span class="bg-brand-100 text-brand-700 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">🔑 Quản lý License</span>' : '',
          !p.admin && p.budgetManager ? '<span class="bg-teal-100 text-teal-700 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">💵 Quản lý Ngân sách</span>' : '',
          !p.admin && p.itAssetsManager ? '<span class="bg-sky-100 text-sky-700 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">🖥️ Quản lý CNTT</span>' : '',
          !p.admin && !p.licenseManager && p.licenseViewer ? '<span class="bg-brand-50 text-brand-600 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">🔎 Xem License</span>' : '',
          !p.admin && !p.budgetManager && p.budgetViewer ? '<span class="bg-teal-50 text-teal-600 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">🔎 Xem Ngân sách</span>' : '',
          !p.admin && !p.itAssetsManager && p.itAssetsViewer ? '<span class="bg-sky-50 text-sky-600 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">🔎 Xem CNTT</span>' : '',
          !p.admin && p.licenseApprover ? '<span class="bg-indigo-100 text-indigo-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">✅ Duyệt License</span>' : '',
          !p.admin && p.budgetApprover ? '<span class="bg-indigo-100 text-indigo-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">✅ Duyệt Ngân sách</span>' : '',
          p.licenseSelfApprove ? '<span class="bg-rose-100 text-rose-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">🔓 Tự duyệt đính chính License</span>' : '',
          p.budgetSelfApprove ? '<span class="bg-rose-100 text-rose-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">🔓 Tự duyệt Ngân sách</span>' : '',
          p.uploadAll ? '<span class="bg-blue-100 text-blue-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">Upload:ALL</span>' : '',
          p.downloadAll ? '<span class="bg-rose-100 text-rose-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">Tải:ALL</span>' : '',
          scopeLabel ? `<span class="bg-teal-100 text-teal-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">🔑 ${scopeLabel}</span>` : '',
          budgetScopeLabel ? `<span class="bg-teal-100 text-teal-800 text-[10px] font-bold px-1.5 py-0.5 rounded mr-1">💵 ${budgetScopeLabel}</span>` : ''
        ].join('');

        const isActive = u.active !== false;
        const statusBadge = isActive
          ? '<span class="bg-emerald-100 text-emerald-800 text-[10px] font-bold px-1.5 py-0.5 rounded">🔓 Hoạt động</span>'
          : '<span class="bg-red-100 text-red-800 text-[10px] font-bold px-1.5 py-0.5 rounded">🔒 Đã khóa</span>';

        // 2FA chỉ áp dụng/hiển thị cho Admin (bắt buộc với Admin, không có
        // khái niệm này với tài khoản thường) — xem chú thích ở server.js
        // POST /api/auth/login. Admin KHÔNG tự gỡ được 2FA của chính mình
        // (nút Gỡ ẩn ở đúng dòng của bản thân), chỉ Admin khác gỡ hộ được.
        let mfaCell = '<span class="text-gray-400">—</span>';
        if (p.admin) {
          const isSelf = currentUser && Number(u.id) === Number(currentUser.id);
          const badge = u.totp_enabled
            ? '<span class="bg-emerald-100 text-emerald-800 text-[10px] font-bold px-1.5 py-0.5 rounded">✅ Đã bật</span>'
            : '<span class="bg-amber-100 text-amber-800 text-[10px] font-bold px-1.5 py-0.5 rounded">⚠️ Chưa đăng ký</span>';
          const resetBtn = u.totp_enabled
            ? (isSelf
                ? '<span class="text-[10px] text-gray-400 italic block mt-0.5" title="Không thể tự gỡ 2FA của chính mình">(nhờ Admin khác gỡ)</span>'
                : `<button ${dc('resetUserMfa', u.id, `${escapeJsAttr(u.username)}`)} class="text-[10px] text-red-600 hover:underline font-semibold block mt-0.5">🔓 Gỡ 2FA (hỗ trợ)</button>`)
            : '';
          mfaCell = `${badge}${resetBtn}`;
        }

        return `
          <tr class="hover:bg-gray-50 ${isActive ? '' : 'opacity-60'}">
            <td class="border p-2 font-bold font-mono text-blue-900">${escapeHtml(u.username)}</td>
            <td class="border p-2 font-semibold">${escapeHtml(u.name)}</td>
            <td class="border p-2 text-gray-600">${escapeHtml(u.email || 'N/A')} / ${escapeHtml(u.phone || 'N/A')}</td>
            <td class="border p-2">${escapeHtml(u.dept)}</td>
            <td class="border p-2">${permTags || '<span class="text-gray-400">Quyền cơ bản</span>'}</td>
            <td class="border p-2 text-center">${statusBadge}</td>
            <td class="border p-2 text-center">${mfaCell}</td>
            <td class="border p-2 text-center space-x-1 whitespace-nowrap">
              <button ${dc('editUser', u.id)} class="bg-blue-600 text-white px-2 py-0.5 rounded font-bold">Sửa</button>
              <button ${dc('toggleUserActive', u.id)} class="${isActive ? 'bg-amber-600' : 'bg-emerald-600'} text-white px-2 py-0.5 rounded font-bold">${isActive ? 'Khóa' : 'Kích hoạt'}</button>
              <button ${dc('deleteUser', u.id)} class="bg-red-600 text-white px-2 py-0.5 rounded font-bold">Xóa</button>
            </td>
          </tr>
        `;
      }).join('');
      renderPaginationBar('userTablePaginationBox', 'userTable', DB.users.length, 'renderUsers', { itemLabel: 'người dùng' });
    }

    async function saveEmailConfig(e) {
      e.preventDefault();
      const prevEmailConfig = DB.emailConfig;
      DB.emailConfig = {
        enabled: document.getElementById('cfgEmailEnabled').value === 'true',
        smtpHost: document.getElementById('cfgSmtpHost').value.trim(),
        smtpPort: parseInt(document.getElementById('cfgSmtpPort').value, 10) || 587,
        smtpSecure: document.getElementById('cfgSmtpSecure').value === 'true',
        smtpTlsRejectUnauthorized: document.getElementById('cfgSmtpTlsReject').value === 'true',
        smtpIgnoreStartTls: document.getElementById('cfgSmtpIgnoreStartTls').checked,
        senderEmail: document.getElementById('cfgSenderEmail').value.trim(),
        smtpUser: document.getElementById('cfgSmtpUser').value.trim(),
        // Để trống = giữ nguyên mật khẩu cũ đã lưu (server tự xử lý) — không
        // bao giờ ghi đè bằng chuỗi rỗng nếu Admin không chủ động đổi.
        smtpPass: document.getElementById('cfgSmtpPass').value
      };
      const ok = await syncStorage('emailConfig');
      if (!ok) { DB.emailConfig = prevEmailConfig; return; }
      logSystemAction('CONFIG', 'UPDATE_SMTP_CONFIG', `Cập nhật cấu hình SMTP Server thành công.`, 'SUCCESS', 'SMTP');
      showToast('Đã lưu cấu hình Email thành công!', 'success');
    }

    // (Bỏ qua STARTTLS) Chỉ có ý nghĩa khi đã chọn "Không" ở Kết nối bảo mật —
    // chọn "Có" (SSL ngay từ đầu) thì không còn STARTTLS nào để bỏ qua, ẩn đi
    // tránh Admin tưởng 2 lựa chọn này liên quan/phụ thuộc nhau.
    function onCfgSmtpSecureChange() {
      const isSecure = document.getElementById('cfgSmtpSecure').value === 'true';
      document.getElementById('cfgSmtpIgnoreStartTlsWrap').classList.toggle('hidden', isSecure);
    }
    function loadEmailConfigToForm() {
      if (!DB.emailConfig) return;
      document.getElementById('cfgEmailEnabled').value = DB.emailConfig.enabled !== false ? 'true' : 'false';
      document.getElementById('cfgSmtpHost').value = DB.emailConfig.smtpHost || 'smtp.gmail.com';
      document.getElementById('cfgSmtpPort').value = DB.emailConfig.smtpPort || 587;
      document.getElementById('cfgSmtpSecure').value = DB.emailConfig.smtpSecure ? 'true' : 'false';
      document.getElementById('cfgSmtpTlsReject').value = DB.emailConfig.smtpTlsRejectUnauthorized !== false ? 'true' : 'false';
      document.getElementById('cfgSmtpIgnoreStartTls').checked = !!DB.emailConfig.smtpIgnoreStartTls;
      onCfgSmtpSecureChange();
      document.getElementById('cfgSenderEmail').value = DB.emailConfig.senderEmail || 'dms-noreply@company.com';
      document.getElementById('cfgSmtpUser').value = DB.emailConfig.smtpUser || '';
      // Mật khẩu thật không bao giờ được server trả về — chỉ để trống ô nhập,
      // placeholder báo đã có cấu hình hay chưa (giống hệt cách xử lý mật
      // khẩu tài khoản dịch vụ AD).
      document.getElementById('cfgSmtpPass').value = '';
      document.getElementById('cfgSmtpPass').placeholder = DB.emailConfig.smtpPass ? 'Đã có mật khẩu (để trống nếu không đổi)' : 'Để trống nếu không đổi';
    }

    // Gửi thử bằng CHÍNH giá trị đang gõ trên form (không bắt buộc đã Lưu) —
    // trả thẳng lỗi SMTP thật (nodemailer) để Admin tự chẩn đoán, VD gateway
    // Postfix nội bộ dùng chứng chỉ tự ký sẽ báo rõ "self signed certificate"
    // thay vì phải đoán qua System Logs.
    // Dòng giải thích ngắn cho từng mã lỗi/lệnh SMTP thường gặp — giúp Admin
    // (không rành SMTP) hiểu ngay ý nghĩa thay vì phải hỏi lại.
    function emailTestErrorHint(body) {
      if (!body) return '';
      if (body.command === 'CONN' && body.code === 'ETIMEDOUT' && /^Greeting/.test(body.error || '')) {
        return 'Kết nối TCP thành công nhưng server KHÔNG gửi lời chào SMTP trong thời gian chờ — có thể do server cố ý trì hoãn lâu hơn (chống spam) hoặc sai cổng/giao thức.';
      }
      if (body.command === 'CONN' && body.error === 'Timeout') {
        return 'Kết nối TCP thành công nhưng 2 bên không trao đổi được gì thêm — thường do sai cổng (VD gửi plaintext vào cổng chỉ nhận TLS, hoặc ngược lại), hoặc server cố ý im lặng.';
      }
      if (body.code === 'ECONNRESET' || /ECONNRESET/.test(body.error || '')) {
        return 'Server chủ động cắt kết nối ngay sau khi nhận dữ liệu đầu tiên — thường do gửi sai kiểu mã hoá (VD gửi TLS vào cổng chỉ nhận plaintext).';
      }
      if (body.code === 'ECONNREFUSED' || /ECONNREFUSED/.test(body.error || '')) {
        return 'Không có gì đang lắng nghe ở đúng host:port này — kiểm tra lại địa chỉ/cổng, hoặc firewall chặn.';
      }
      if (/wrong version number/i.test(body.error || '')) {
        return 'Đã gửi gói TLS nhưng nhận lại dữ liệu không phải TLS hợp lệ — gần như chắc chắn chọn sai "Kết nối bảo mật (SSL)" so với cổng đang dùng.';
      }
      if (body.code === 'EAUTH' || /535|Invalid login/i.test(body.error || '')) {
        return 'Server đã bắt tay xong, chỉ sai tài khoản/mật khẩu SMTP.';
      }
      return '';
    }
    async function testEmailConfig() {
      const to = document.getElementById('cfgEmailTestTo').value.trim();
      if (!to) return showToast('Vui lòng nhập email để gửi thử!', 'warning');
      const btn = document.querySelector('[data-evt-click="testEmailConfig"]');
      const originalText = btn ? btn.innerText : '';
      const resultBox = document.getElementById('cfgEmailTestResultBox');
      if (btn) { btn.disabled = true; btn.innerText = '⏳ Đang gửi...'; }
      if (resultBox) resultBox.classList.add('hidden');
      const testedCfg = {
        smtpHost: document.getElementById('cfgSmtpHost').value.trim(),
        smtpPort: parseInt(document.getElementById('cfgSmtpPort').value, 10) || 587,
        smtpSecure: document.getElementById('cfgSmtpSecure').value === 'true',
        smtpTlsRejectUnauthorized: document.getElementById('cfgSmtpTlsReject').value === 'true',
        smtpIgnoreStartTls: document.getElementById('cfgSmtpIgnoreStartTls').checked,
        senderEmail: document.getElementById('cfgSenderEmail').value.trim(),
        smtpUser: document.getElementById('cfgSmtpUser').value.trim(),
        smtpPass: document.getElementById('cfgSmtpPass').value
      };
      const startedAt = Date.now();
      try {
        const result = await apiFetch('/api/system/email-config/test', { method: 'POST', body: JSON.stringify({ to, ...testedCfg }) });
        showToast(`Đã gửi email thử tới ${to} thành công! Kiểm tra hộp thư để xác nhận.`, 'success');
        if (resultBox) {
          resultBox.className = 'mt-2 p-3 rounded border text-xs font-mono whitespace-pre-wrap bg-success-50 border-success-100 text-success-700';
          resultBox.textContent = `✅ THÀNH CÔNG — ${testedCfg.smtpHost}:${testedCfg.smtpPort} (SSL=${testedCfg.smtpSecure ? 'Có' : 'Không'}${testedCfg.smtpIgnoreStartTls ? ', bỏ qua STARTTLS' : ''})\nThời gian: ${result && result.elapsedMs !== undefined ? result.elapsedMs : Date.now() - startedAt} ms`;
        }
      } catch (err) {
        const elapsedClient = Date.now() - startedAt;
        const b = err.body || {};
        showToast(`Gửi email thử thất bại: ${err.message}`, 'danger');
        if (resultBox) {
          const hint = emailTestErrorHint(b);
          const lines = [
            `⛔ THẤT BẠI — ${testedCfg.smtpHost}:${testedCfg.smtpPort} (SSL=${testedCfg.smtpSecure ? 'Có' : 'Không'}${testedCfg.smtpIgnoreStartTls ? ', bỏ qua STARTTLS' : ''}, Xác thực chứng chỉ TLS=${testedCfg.smtpTlsRejectUnauthorized ? 'Có' : 'Không'})`,
            `Thời gian xử lý: ${b.elapsedMs !== undefined ? b.elapsedMs : elapsedClient} ms`,
            `Lỗi: ${err.message}`,
            b.code ? `Mã lỗi (code): ${b.code}` : null,
            b.command ? `Dừng ở bước (command): ${b.command}` : null,
            (b.responseCode || b.response) ? `Phản hồi thô từ server: ${b.responseCode || ''} ${b.response || ''}`.trim() : null,
            hint ? `→ ${hint}` : null
          ].filter(Boolean);
          resultBox.className = 'mt-2 p-3 rounded border text-xs font-mono whitespace-pre-wrap bg-danger-50 border-danger-100 text-danger-700';
          resultBox.textContent = lines.join('\n');
        }
      } finally {
        if (resultBox) resultBox.classList.remove('hidden');
        if (btn) { btn.disabled = false; btn.innerText = originalText; }
      }
    }

    async function saveLdapConfig(e) {
      e.preventDefault();
      const enabled = document.getElementById('cfgLdapEnabled').value === 'true';
      const url = document.getElementById('cfgLdapUrl').value.trim();
      const domain = document.getElementById('cfgLdapDomain').value.trim();
      if (enabled && !/^ldaps?:\/\//i.test(url)) {
        return showToast('URL máy chủ LDAP không hợp lệ (phải bắt đầu bằng ldap:// hoặc ldaps://).', 'danger');
      }
      if (enabled && !domain) {
        return showToast('Vui lòng nhập Domain / Tên NetBIOS.', 'danger');
      }
      // Gộp (không ghi đè hoàn toàn) vì cùng 1 đối tượng ldapConfig còn được dùng
      // chung bởi form "Đồng Bộ Tài Khoản AD" bên dưới — ghi đè hết sẽ xóa mất
      // cấu hình đồng bộ AD đã lưu trước đó.
      const prevLdapConfig = DB.ldapConfig;
      DB.ldapConfig = {
        ...DB.ldapConfig,
        enabled,
        url,
        bindFormat: document.getElementById('cfgLdapBindFormat').value,
        domain,
        tlsRejectUnauthorized: document.getElementById('cfgLdapTlsReject').value === 'true'
      };
      const ok = await syncStorage('ldapConfig');
      if (!ok) { DB.ldapConfig = prevLdapConfig; return; }
      logSystemAction('CONFIG', 'UPDATE_LDAP_CONFIG', `Cập nhật cấu hình đăng nhập LDAP/Active Directory (${enabled ? 'Bật' : 'Tắt'}).`, 'SUCCESS', 'LDAP');
      showToast('Đã lưu cấu hình LDAP thành công!', 'success');
    }

    function loadLdapConfigToForm() {
      if (!DB.ldapConfig) return;
      document.getElementById('cfgLdapEnabled').value = DB.ldapConfig.enabled ? 'true' : 'false';
      document.getElementById('cfgLdapUrl').value = DB.ldapConfig.url || '';
      document.getElementById('cfgLdapBindFormat').value = DB.ldapConfig.bindFormat || 'upn';
      document.getElementById('cfgLdapDomain').value = DB.ldapConfig.domain || '';
      document.getElementById('cfgLdapTlsReject').value = DB.ldapConfig.tlsRejectUnauthorized !== false ? 'true' : 'false';
      document.getElementById('cfgAdSyncEnabled').value = DB.ldapConfig.adSyncEnabled ? 'true' : 'false';
      document.getElementById('cfgAdServiceBindDn').value = DB.ldapConfig.serviceBindDn || '';
      document.getElementById('cfgAdServicePassword').value = '';
      document.getElementById('cfgAdSearchBaseDn').value = DB.ldapConfig.searchBaseDn || '';
      document.getElementById('cfgAdCompanyAttr').value = DB.ldapConfig.companyAttr || '';
      document.getElementById('cfgAdOrgUnitAttr').value = DB.ldapConfig.orgUnitAttr || '';
    }

    async function saveAdSyncConfig(e) {
      e.preventDefault();
      const adSyncEnabled = document.getElementById('cfgAdSyncEnabled').value === 'true';
      const serviceBindDn = document.getElementById('cfgAdServiceBindDn').value.trim();
      const servicePassword = document.getElementById('cfgAdServicePassword').value;
      const searchBaseDn = document.getElementById('cfgAdSearchBaseDn').value.trim();
      if (adSyncEnabled && (!DB.ldapConfig || !DB.ldapConfig.url || !/^ldaps?:\/\//i.test(DB.ldapConfig.url))) {
        return showToast('Vui lòng cấu hình LDAP Server URL hợp lệ ở phần trên trước.', 'danger');
      }
      if (adSyncEnabled && !serviceBindDn) return showToast('Vui lòng nhập Bind DN tài khoản dịch vụ.', 'danger');
      if (adSyncEnabled && !searchBaseDn) return showToast('Vui lòng nhập Base DN tìm kiếm.', 'danger');
      // Gộp vào ldapConfig chung, không ghi đè phần cấu hình đăng nhập ở form trên.
      const prevLdapConfig = DB.ldapConfig;
      DB.ldapConfig = {
        ...DB.ldapConfig,
        adSyncEnabled,
        serviceBindDn,
        servicePassword, // để trống = giữ nguyên mật khẩu cũ (server tự xử lý)
        searchBaseDn,
        companyAttr: document.getElementById('cfgAdCompanyAttr').value.trim(),
        orgUnitAttr: document.getElementById('cfgAdOrgUnitAttr').value.trim()
      };
      const ok = await syncStorage('ldapConfig');
      if (!ok) { DB.ldapConfig = prevLdapConfig; return; }
      logSystemAction('CONFIG', 'UPDATE_AD_SYNC_CONFIG', `Cập nhật cấu hình đồng bộ tài khoản AD (${adSyncEnabled ? 'Bật' : 'Tắt'}).`, 'SUCCESS', 'AD');
      showToast('Đã lưu cấu hình đồng bộ AD thành công!', 'success');
      document.getElementById('cfgAdServicePassword').value = '';
    }

    // --- Cấu hình loại file được phép tải lên (Quản lý Tài liệu / Hợp đồng &
    // Bảo lãnh — mỗi module 1 danh sách riêng, xem server.js EXT_MAGIC_SIGNATURES
    // + getUploadAllowedExt). allowedExt RỖNG = không giới hạn.
    const UPLOAD_EXT_PRESET_GROUPS = [
      { label: 'PDF', exts: ['pdf'] },
      { label: 'Word (doc, docx)', exts: ['doc', 'docx'] },
      { label: 'Excel (xls, xlsx)', exts: ['xls', 'xlsx'] },
      { label: 'PowerPoint (ppt, pptx)', exts: ['ppt', 'pptx'] },
      { label: 'Ảnh (jpg, png, gif)', exts: ['jpg', 'jpeg', 'png', 'gif'] },
      { label: 'Văn bản (txt)', exts: ['txt'] },
      { label: 'Nén (zip, rar)', exts: ['zip', 'rar'] }
    ];
    const UPLOAD_CFG_KIND_META = {
      doc: { dbKey: 'docUploadConfig', modeId: 'cfgDocUploadMode', boxId: 'cfgDocUploadExtBox', groupsId: 'cfgDocUploadExtGroups', customId: 'cfgDocUploadExtCustom', noun: 'Quản lý Tài liệu' },
      contract: { dbKey: 'contractUploadConfig', modeId: 'cfgContractUploadMode', boxId: 'cfgContractUploadExtBox', groupsId: 'cfgContractUploadExtGroups', customId: 'cfgContractUploadExtCustom', noun: 'Hợp đồng & Bảo lãnh' }
    };

    function extListToAccept(allowedExt) {
      if (!Array.isArray(allowedExt) || allowedExt.length === 0) return '';
      return allowedExt.map(e => '.' + e).join(',');
    }

    // Đặt lại thuộc tính "accept" của các ô chọn file theo đúng cấu hình hiện
    // tại — gọi lại sau mỗi lần bootstrap/lưu cấu hình để không cần tải lại trang.
    function applyUploadAcceptAttrs() {
      const docAllowedExt = (DB.docUploadConfig && DB.docUploadConfig.allowedExt) || [];
      const docAccept = extListToAccept(docAllowedExt);
      const docFileEl = document.getElementById('docFile');
      if (docFileEl) {
        if (docAccept) docFileEl.setAttribute('accept', docAccept); else docFileEl.removeAttribute('accept');
      }
      const docLabelEl = document.getElementById('docUploadAllowedExtLabel');
      if (docLabelEl) {
        docLabelEl.innerText = docAllowedExt.length > 0
          ? `chỉ chấp nhận: ${docAllowedExt.map(e => '.' + e).join(', ')}`
          : 'mọi loại file';
      }
      const ctrAccept = extListToAccept(DB.contractUploadConfig && DB.contractUploadConfig.allowedExt);
      ['contractFilesMain', 'contractFilesProposal', 'addendumFilesMain', 'addendumFilesProposal', 'guaranteeFilesMain'].forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        if (ctrAccept) el.setAttribute('accept', ctrAccept); else el.removeAttribute('accept');
      });
    }

    function renderUploadExtGroupCheckboxes(kind) {
      const meta = UPLOAD_CFG_KIND_META[kind];
      const container = document.getElementById(meta.groupsId);
      if (!container) return;
      container.innerHTML = UPLOAD_EXT_PRESET_GROUPS.map((g, i) => `
        <label class="flex items-center gap-1.5 bg-gray-50 border rounded px-2 py-1 cursor-pointer">
          <input type="checkbox" id="${meta.modeId}_grp_${i}">
          <span>${g.label}</span>
        </label>
      `).join('');
    }

    function onCfgUploadModeChange(kind) {
      const meta = UPLOAD_CFG_KIND_META[kind];
      const mode = document.getElementById(meta.modeId).value;
      document.getElementById(meta.boxId).classList.toggle('hidden', mode === 'unrestricted');
    }

    function loadUploadConfigToForm(kind) {
      const meta = UPLOAD_CFG_KIND_META[kind];
      const cfg = DB[meta.dbKey] || {};
      const allowedExt = Array.isArray(cfg.allowedExt) ? cfg.allowedExt : [];
      renderUploadExtGroupCheckboxes(kind);
      document.getElementById(meta.modeId).value = allowedExt.length > 0 ? 'restricted' : 'unrestricted';
      onCfgUploadModeChange(kind);
      const covered = new Set();
      UPLOAD_EXT_PRESET_GROUPS.forEach((g, i) => {
        const allIn = g.exts.every(e => allowedExt.includes(e));
        const cb = document.getElementById(`${meta.modeId}_grp_${i}`);
        if (cb) cb.checked = allIn;
        if (allIn) g.exts.forEach(e => covered.add(e));
      });
      document.getElementById(meta.customId).value = allowedExt.filter(e => !covered.has(e)).join(', ');
    }

    function getUploadConfigFromForm(kind) {
      const meta = UPLOAD_CFG_KIND_META[kind];
      if (document.getElementById(meta.modeId).value === 'unrestricted') return { allowedExt: [] };
      const exts = new Set();
      UPLOAD_EXT_PRESET_GROUPS.forEach((g, i) => {
        const cb = document.getElementById(`${meta.modeId}_grp_${i}`);
        if (cb && cb.checked) g.exts.forEach(e => exts.add(e));
      });
      document.getElementById(meta.customId).value.split(',')
        .map(s => s.trim().toLowerCase().replace(/^\./, ''))
        .filter(Boolean)
        .forEach(e => exts.add(e));
      return { allowedExt: [...exts] };
    }

    async function saveUploadConfig(kind) {
      const meta = UPLOAD_CFG_KIND_META[kind];
      const next = getUploadConfigFromForm(kind);
      if (next.allowedExt.length === 0 && document.getElementById(meta.modeId).value === 'restricted') {
        return showToast('Vui lòng chọn ít nhất 1 loại file được phép, hoặc chuyển về "Không giới hạn".', 'warning');
      }
      const prev = DB[meta.dbKey];
      DB[meta.dbKey] = next;
      const ok = await syncStorage(meta.dbKey);
      if (!ok) { DB[meta.dbKey] = prev; return; }
      applyUploadAcceptAttrs();
      showToast(`Đã lưu cấu hình loại file được phép — ${meta.noun}.`, 'success');
    }

    async function saveDocUploadConfig(e) { e.preventDefault(); await saveUploadConfig('doc'); }
    async function saveContractUploadConfig(e) { e.preventDefault(); await saveUploadConfig('contract'); }

    function downloadUserTemplate() {
      downloadXlsxFile('user_import_template.xlsx',
        ['username', 'password', 'fullName', 'email', 'phone', 'dept'],
        [['user_demo', '123456', 'Nguyễn Văn Demo', 'demo@company.com', '0987654321', 'Phòng Kế Toán']]);
    }

    function exportUsersXlsx() {
      downloadXlsxFile(`dms_users_export_${Date.now()}.xlsx`,
        ['username', 'fullName', 'email', 'phone', 'dept'],
        DB.users.map(u => [u.username, u.name, u.email || '', u.phone || '', u.dept]));
    }

    async function importUsersXlsx(e) {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const rows = await readXlsxRows(file, ['username', 'pass', 'name', 'email', 'phone', 'dept'], ['username', 'password', 'fullName', 'email', 'phone', 'dept']);
        // Khác 4 màn nhập Excel còn lại (mỗi màn có API /import riêng, đối
        // chiếu trùng ở server) — danh sách người dùng đã có sẵn đầy đủ ở
        // DB.users (client), nên đối chiếu trùng NGAY tại đây, không cần gọi
        // server trước. Trước đây tài khoản trùng username bị ÂM THẦM bỏ qua
        // (kể cả trùng NGAY TRONG file), không đếm, không báo — nay báo rõ và
        // hỏi Ghi đè/Bỏ qua giống các màn nhập Excel khác.
        const errors = [];
        const seenInFile = new Set();
        const duplicateUsernames = [];
        rows.forEach((r, i) => {
          if (!r.username) return;
          if (seenInFile.has(r.username)) {
            errors.push(`Dòng ${i + 2}: tài khoản [${r.username}] bị trùng với 1 dòng khác trong cùng file này.`);
            return;
          }
          seenInFile.add(r.username);
          if (DB.users.some(u => u.username === r.username)) duplicateUsernames.push(r.username);
        });

        let duplicateAction = null;
        if (duplicateUsernames.length > 0) {
          duplicateAction = await resolveXlsxDuplicateAction(duplicateUsernames.length, duplicateUsernames);
          if (!duplicateAction) { e.target.value = ''; return; }
        }

        const prevUsers = DB.users;
        const newUsers = DB.users.map(u => ({ ...u }));
        let created = 0, updated = 0, skipped = 0;
        rows.forEach(r => {
          if (!r.username || !seenInFile.has(r.username)) return; // bỏ dòng trùng-trong-file đã báo lỗi ở trên
          const existingIdx = newUsers.findIndex(u => u.username === r.username);
          if (existingIdx !== -1) {
            if (duplicateAction === 'overwrite') {
              const u = newUsers[existingIdx];
              // Không set .pass nếu file để trống mật khẩu — giữ nguyên mật khẩu
              // cũ (đúng cách server xử lý sẵn khi lưu danh sách người dùng),
              // chỉ đổi khi Admin CHỦ Ý điền mật khẩu mới trong file.
              newUsers[existingIdx] = { ...u, name: r.name || u.name, email: r.email || '', phone: r.phone || '', dept: r.dept || u.dept, ...(r.pass ? { pass: r.pass } : {}) };
              updated++;
            } else {
              skipped++;
            }
            return;
          }
          newUsers.push({
            id: Date.now() + Math.random(),
            username: r.username, pass: r.pass, name: r.name, email: r.email, phone: r.phone, dept: r.dept,
            perms: { admin: false, uploadAll: false, viewDraftAll: false, viewApprovedAll: false, downloadAll: false }
          });
          created++;
        });
        DB.users = newUsers;
        const ok = await syncStorage('users');
        if (!ok) { DB.users = prevUsers; e.target.value = ''; return; }
        showToast(`Đã nhập ${created} tài khoản mới, cập nhật ${updated}${skipped ? `, bỏ qua ${skipped} dòng trùng` : ''}.`, 'success');
        reportImportErrors(errors);
        renderUsers();
      } catch (err) {
        showToast(err.message || 'Không thể nhập file Excel.', 'danger');
      }
      e.target.value = '';
    }

    // --- LOG HỆ THỐNG ---
    // (LOG-04) true khi có thể còn log cũ hơn những gì đã tải (300 dòng đầu từ
    // bootstrap, hoặc trang kế tiếp qua loadOlderSystemLogs) — điều khiển hiện/
    // ẩn nút "Tải thêm log cũ hơn".
    let hasMoreOlderLogs = false;
    function renderSystemLogs() {
      const tbody = document.getElementById('systemLogTableBody');
      if (!tbody) return;
      const loadOlderBtn = document.getElementById('loadOlderLogsBtn');
      if (loadOlderBtn) loadOlderBtn.classList.toggle('hidden', !hasMoreOlderLogs);

      const mod = document.getElementById('filterLogModule').value;
      const status = document.getElementById('filterLogStatus').value;
      const kw = document.getElementById('filterLogKeyword').value.toLowerCase().trim();

      const filtered = DB.systemLogs.filter(l => {
        if (mod && l.module !== mod) return false;
        if (status && l.status !== status) return false;
        if (kw && !(l.username.toLowerCase().includes(kw) || l.description.toLowerCase().includes(kw) || l.ipAddress.includes(kw))) return false;
        return true;
      });

      if (filtered.length === 0) {
        tbody.innerHTML = `<tr><td colspan="7" class="text-center p-4 text-gray-500">Không tìm thấy dữ liệu nhật ký hệ thống.</td></tr>`;
      } else {
        const pageItems = paginateSlice('systemLogs', filtered);
        tbody.innerHTML = pageItems.map(l => `
          <tr class="hover:bg-gray-50">
            <td class="border p-2 font-mono text-[11px] text-gray-600">${escapeHtml(l.timestamp)}</td>
            <td class="border p-2 font-bold">${escapeHtml(l.fullName)} (${escapeHtml(l.username)})</td>
            <td class="border p-2 font-mono text-[11px]">${escapeHtml(l.ipAddress)}</td>
            <td class="border p-2 font-bold text-blue-900">${escapeHtml(l.module)}</td>
            <td class="border p-2 font-semibold">${escapeHtml(l.actionType)}</td>
            <td class="border p-2">${escapeHtml(l.description)}</td>
            <td class="border p-2 text-center">
              <span class="px-2 py-0.5 rounded text-[10px] font-bold ${l.status === 'SUCCESS' ? 'bg-green-100 text-green-800' : 'bg-red-100 text-red-800'}">${escapeHtml(l.status)}</span>
            </td>
          </tr>
        `).join('');
      }
      renderPaginationBar('systemLogPaginationBox', 'systemLogs', filtered.length, 'renderSystemLogs', { itemLabel: 'dòng log' });
    }

    // (LOG-04) Tải tiếp trang log cũ hơn qua GET /api/logs (phân trang kiểu
    // keyset bằng beforeId, thật ở tầng CSDL) — trước đây bootstrap chỉ tải
    // đúng 300 dòng mới nhất và KHÔNG có cách nào khác để xem log cũ hơn.
    async function loadOlderSystemLogs() {
      const btn = document.getElementById('loadOlderLogsBtn');
      const oldest = DB.systemLogs.length > 0 ? DB.systemLogs[DB.systemLogs.length - 1].id : null;
      try {
        if (btn) { btn.disabled = true; btn.textContent = 'Đang tải…'; }
        const qs = oldest != null ? `?beforeId=${encodeURIComponent(oldest)}&limit=100` : '?limit=100';
        const result = await apiFetch(`/api/logs${qs}`);
        DB.systemLogs = DB.systemLogs.concat(result.logs || []);
        hasMoreOlderLogs = !!result.hasMore;
        renderSystemLogs();
      } catch (e) {
        showToast('Lỗi tải thêm log: ' + e.message, 'danger');
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Tải thêm log cũ hơn…'; }
      }
    }

    async function clearSystemLogs() {
      const ok = await showConfirm({
        title: 'Xóa toàn bộ log',
        message: 'Bạn có chắc chắn muốn xóa toàn bộ log nhật ký hệ thống? Thao tác này không thể hoàn tác.',
        danger: true, confirmText: 'Xóa Tất Cả', requiredText: 'XÓA'
      });
      if (!ok) return;
      try {
        await apiFetch('/api/logs', { method: 'DELETE' });
        DB.systemLogs = [];
        hasMoreOlderLogs = false;
        showToast('Đã xóa toàn bộ log nhật ký hệ thống.', 'success');
        renderSystemLogs();
      } catch (e) {
        showToast(e.message, 'danger');
      }
    }

    function exportSystemLogsXlsx() {
      downloadXlsxFile(`system_logs_${Date.now()}.xlsx`,
        ['Timestamp', 'Username', 'FullName', 'IP', 'Module', 'ActionType', 'Description', 'Status'],
        DB.systemLogs.map(l => [l.timestamp, l.username, l.fullName, l.ipAddress, l.module, l.actionType, l.description, l.status]));
    }

    function resetLogFilters() {
      document.getElementById('filterLogModule').value = '';
      document.getElementById('filterLogStatus').value = '';
      document.getElementById('filterLogKeyword').value = '';
      getPaginationState('systemLogs').page = 1;
      renderSystemLogs();
    }

    // --- CÁ NHÂN HÓA PROFILE ---
    function openProfileModal() {
      if (!currentUser) return;
      document.getElementById('pfUsername').value = currentUser.username;
      document.getElementById('pfFullName').value = currentUser.name || '';
      document.getElementById('pfEmail').value = currentUser.email || '';
      document.getElementById('pfPhone').value = currentUser.phone || '';
      document.getElementById('pfNewPass').value = '';
      document.getElementById('pfConfirmPass').value = '';
      document.getElementById('webauthnDeviceLabelInput').value = '';
      document.getElementById('btnPfTabTotp').classList.toggle('hidden', !currentUser.totp_enabled);
      document.getElementById('pf2faRevealPassword').value = '';
      document.getElementById('pf2faDisablePassword').value = '';
      document.getElementById('pf2faRevealResult').classList.add('hidden');
      switchProfileTab('info');
      document.getElementById('profileModal').classList.remove('hidden');
      loadWebauthnDeviceList();
    }

    function closeProfileModal() {
      document.getElementById('profileModal').classList.add('hidden');
    }

    // Tách modal "Cập Nhật Thông Tin Cá Nhân" thành 3 tab (Thông tin/Mật
    // khẩu/Vân tay-Face ID) — trên màn hình mobile thấp, gộp chung 1 form dài
    // trước đây tràn quá chiều cao khả dụng khiến không kéo/bấm được nút Lưu
    // hoặc nút Đăng ký thiết bị. Thông tin + Mật khẩu vẫn cùng 1 <form>/1 lần
    // lưu (submit button đặt ngoài form, trỏ vào qua form="profileForm") vì
    // API /api/profile nhận chung 1 request; tab Vân tay/Face ID độc lập,
    // dùng nút riêng sẵn có (registerWebauthnDevice), không qua submit.
    function switchProfileTab(tab) {
      document.getElementById('pfTabInfo').classList.toggle('hidden', tab !== 'info');
      document.getElementById('pfTabPassword').classList.toggle('hidden', tab !== 'password');
      const isWebauthn = tab === 'webauthn';
      const isTotp = tab === 'totp';
      document.getElementById('profileForm').classList.toggle('hidden', isWebauthn || isTotp);
      document.getElementById('pfFormFooter').classList.toggle('hidden', isWebauthn || isTotp);
      document.getElementById('pfTabWebauthnPanel').classList.toggle('hidden', !isWebauthn);
      document.getElementById('pfTabTotpPanel').classList.toggle('hidden', !isTotp);
      // Gợi ý sẵn tên thiết bị (trình duyệt + hệ điều hành) nhưng vẫn cho tự
      // gõ sửa lại trước khi đăng ký — chỉ điền lần đầu (ô còn trống), không
      // ghi đè nếu user đã tự gõ rồi chuyển qua lại giữa các tab.
      if (isWebauthn) {
        const labelInput = document.getElementById('webauthnDeviceLabelInput');
        if (labelInput && !labelInput.value.trim()) labelInput.value = guessWebauthnDeviceLabel();
      }
      ['Info', 'Password', 'Webauthn', 'Totp'].forEach(key => {
        document.getElementById('btnPfTab' + key).classList.toggle('active', tab === key.toLowerCase());
      });
    }

    async function savePersonalProfile(e) {
      e.preventDefault();
      const newName = document.getElementById('pfFullName').value.trim();
      const newEmail = document.getElementById('pfEmail').value.trim();
      const newPhone = document.getElementById('pfPhone').value.trim();
      const newPass = document.getElementById('pfNewPass').value.trim();
      const confirmPass = document.getElementById('pfConfirmPass').value.trim();

      if (newPass || confirmPass) {
        if (newPass !== confirmPass) return showToast('Mật khẩu xác nhận không khớp!', 'danger');
        if (newPass.length < 6) return showToast('Mật khẩu mới phải có ít nhất 6 ký tự!', 'danger');
      }

      try {
        const data = await apiFetch('/api/profile', {
          method: 'POST',
          body: JSON.stringify({ name: newName, email: newEmail, phone: newPhone, newPassword: newPass || undefined })
        });
        currentUser = data.user;
        // Nếu vừa đổi mật khẩu, server đã ký lại token (xem POST /api/profile)
        // — cập nhật lại mốc hết hạn phiên phía client cho khớp, nếu không
        // initSessionAutoRefresh() sẽ tính nhầm theo mốc cũ đã hết hiệu lực.
        if (data.sessionExpiresAt) sessionExpiresAt = data.sessionExpiresAt;
        const userIdx = DB.users.findIndex(u => u.username === currentUser.username);
        if (userIdx !== -1) DB.users[userIdx] = currentUser;

        document.getElementById('userInfo').innerText = `${currentUser.name} (${currentUser.dept})`;
        document.getElementById('userPhoneInfo').innerText = `📞 ${currentUser.phone || 'Chưa có SĐT'} | ✉️ ${currentUser.email || 'Chưa có Email'}`;

        closeProfileModal();
        showToast('Cập nhật thông tin cá nhân thành công!', 'success');
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    // ============================================================
    // MODULE QUẢN LÝ BẢN QUYỀN — GIAI ĐOẠN 1
    // (Tổ chức công ty / Danh sách nhân viên / Danh mục phần mềm)
    // Dữ liệu độc lập với DB.depts/DB.users — tải riêng qua licenseDB, chỉ khi
    // admin thực sự mở module này (không tải kèm bootstrap chính).
    // ============================================================
    async function loadLicenseBootstrapData() {
      if (licenseDB.loaded) return;
      const isFirstLoad = licenseDB.orgUnits.length === 0 && licenseExpandedNodes.size === 0;
      const data = await apiFetch('/api/license/bootstrap');
      licenseDB.companies = data.companies || [];
      licenseDB.orgUnits = data.orgUnits || [];
      licenseDB.employees = data.employees || [];
      licenseDB.softwareCatalog = data.softwareCatalog || [];
      licenseDB.licenseBatches = data.licenseBatches || [];
      licenseDB.licenseCodes = data.licenseCodes || [];
      licenseDB.licenseCodeAssignments = data.licenseCodeAssignments || [];
      licenseDB.adAccounts = data.adAccounts || [];
      licenseDB.adLastSyncAt = data.adLastSyncAt || null;
      licenseDB.purchaseRounds = data.purchaseRounds || [];
      licenseDB.purchaseRoundItems = data.purchaseRoundItems || [];
      licenseDB.purchaseRegistrations = data.purchaseRegistrations || [];
      licenseDB.budgetRounds = data.budgetRounds || [];
      licenseDB.budgetRoundItems = data.budgetRoundItems || [];
      licenseDB.budgetRegistrations = data.budgetRegistrations || [];
      licenseDB.budgetActuals = data.budgetActuals || [];
      licenseDB.budgetItemCatalog = data.budgetItemCatalog || [];
      licenseDB.bulkAllocationRequests = data.bulkAllocationRequests || [];
      licenseDB.bulkAllocationItems = data.bulkAllocationItems || [];
      licenseDB.licenseControlConfig = data.licenseControlConfig || null;
      licenseDB.licenseControlRunState = data.licenseControlRunState || null;
      licenseDB.loaded = true;
      // Chỉ đặt mặc định (mở các đơn vị cấp cao nhất) ở lần tải đầu tiên — các
      // lần tải lại sau (sau khi thêm/sửa/xóa) phải GIỮ NGUYÊN trạng thái
      // đóng/mở người dùng đang thấy (kể cả đơn vị cha vừa được tự mở khi thêm
      // đơn vị con), chỉ dọn các id không còn tồn tại.
      if (isFirstLoad) {
        licenseExpandedNodes = new Set(licenseDB.orgUnits.filter(u => !u.parentId).map(u => u.id));
      } else {
        const validIds = new Set(licenseDB.orgUnits.map(u => u.id));
        licenseExpandedNodes = new Set([...licenseExpandedNodes].filter(id => validIds.has(id)));
      }
    }

    // Chuyển mục con module Bản quyền — 1 hàng tab phẳng (xem #licenseSubNavRow).
    function switchLicenseSubTab(subName) {
      if (!currentUser || !(currentUser.perms.admin || currentUser.perms.licenseManager || currentUser.perms.licenseViewer || currentUser.perms.licenseApprover)) return;

      const subs = { emp: 'licenseSubEmp', software: 'licenseSubSoftware', batch: 'licenseSubBatch', alloc: 'licenseSubAlloc', revokeEmp: 'licenseSubRevokeEmp', ad: 'licenseSubAD', purchase: 'licenseSubPurchase', rounds: 'licenseSubRounds', budget: 'licenseSubBudget', reports: 'licenseSubReports' };
      const btns = { emp: 'btnLicenseSubEmp', software: 'btnLicenseSubSoftware', batch: 'btnLicenseSubBatch', alloc: 'btnLicenseSubAlloc', revokeEmp: 'btnLicenseSubRevokeEmp', ad: 'btnLicenseSubAD', purchase: 'btnLicenseSubPurchase', rounds: 'btnLicenseSubRounds', budget: 'btnLicenseSubBudget', reports: 'btnLicenseSubReports' };
      Object.keys(subs).forEach(key => {
        document.getElementById(subs[key]).classList.toggle('hidden', key !== subName);
        document.getElementById(btns[key]).classList.toggle('active', key === subName);
      });

      loadLicenseBootstrapData().then(() => {
        if (subName === 'emp') { populateCompanyFilterSelects(); renderLicenseEmployees(); }
        if (subName === 'software') renderSoftwareTable();
        if (subName === 'batch') renderBatchTable();
        if (subName === 'alloc') { populateAllocFilterSelects(); renderAllocTable(); renderBulkAllocRequestsTable(); }
        if (subName === 'revokeEmp') { resetRevokeEmpPanel(); }
        if (subName === 'ad') { renderAdAccountsTable(); }
        if (subName === 'purchase') { populateRegistrationFilterSelects(); renderRegistrationsTable(); }
        if (subName === 'rounds') { renderRoundsList(); populateAdminRegFilterSelects(); renderAdminRegistrationsTable(); }
        if (subName === 'budget') { renderBudgetRoundsList(); populateBudgetRegFilterSelects(); renderBudgetRegistrationsTable(); }
        if (subName === 'reports') { populateLicenseReportFilterSelects(); loadAndRenderLicenseReports(); renderSoftwareDetailReport(); }
      }).catch(err => showToast(err.message || 'Không thể tải dữ liệu module Bản quyền.', 'danger'));
    }

    function closeLicenseModal(id) {
      document.getElementById(id).classList.add('hidden');
    }
    function openLicenseModal(id) {
      document.getElementById(id).classList.remove('hidden');
    }

    // --- Cây tổ chức công ty ---
    function orgUnitPath(id) {
      const parts = [];
      let cur = licenseDB.orgUnits.find(u => u.id === id);
      while (cur) { parts.unshift(cur.name); cur = licenseDB.orgUnits.find(u => u.id === cur.parentId); }
      return parts.join(' / ');
    }
    function companyOfOrgUnit(id) {
      const u = licenseDB.orgUnits.find(x => x.id === id);
      return u ? licenseDB.companies.find(c => c.id === u.companyId) : null;
    }

    function renderCompanyList() {
      const container = document.getElementById('companyListContainer');
      if (licenseDB.companies.length === 0) {
        container.innerHTML = `<div class="text-center text-gray-500 text-sm p-6 border rounded bg-gray-50">Chưa có công ty nào — bấm "+ Thêm công ty" để bắt đầu.</div>`;
        return;
      }
      container.innerHTML = licenseDB.companies.map(c => `
        <div class="bg-white border rounded-lg shadow-sm overflow-hidden">
          <div class="flex justify-between items-center gap-2 px-4 py-3 bg-teal-50 border-b">
            <div class="flex items-center gap-2">
              <h3 class="font-bold text-teal-900 text-sm">${escapeHtml(c.name)}</h3>
              <span class="text-[10px] font-bold text-teal-700 bg-teal-100 px-2 py-0.5 rounded">${escapeHtml(c.code)}</span>
              ${budget2CompanyTypeBadge(c.companyType)}
            </div>
            <div class="flex gap-1 text-xs">
              <button ${dc('openOrgUnitModal', c.id, null)} class="px-2 py-1 rounded hover:bg-brand-100 font-semibold text-brand-700">+ Thêm đơn vị</button>
              <button ${dc('openCompanyModal', c.id)} class="px-2 py-1 rounded hover:bg-brand-100 text-brand-700">✏️ Sửa</button>
              <button ${dc('deleteCompany', c.id)} class="px-2 py-1 rounded hover:bg-red-100 text-red-600">🗑️</button>
            </div>
          </div>
          <div class="p-3">${renderOrgChildren(c.id, null)}</div>
        </div>
      `).join('');
    }

    function renderOrgChildren(companyId, parentId) {
      const children = licenseDB.orgUnits.filter(u => u.companyId === companyId && u.parentId === parentId);
      if (children.length === 0) {
        return parentId === null ? `<div class="text-xs text-gray-400 py-1">Chưa có đơn vị nào.</div>` : '';
      }
      return children.map(u => {
        const grandChildren = licenseDB.orgUnits.filter(x => x.parentId === u.id);
        const empCount = licenseDB.employees.filter(e => e.orgUnitId === u.id).length;
        const hasChildren = grandChildren.length > 0;
        const expanded = licenseExpandedNodes.has(u.id);
        return `
          <div>
            <div class="flex items-center gap-2 py-1.5 px-1 rounded hover:bg-gray-50 group">
              <button ${dc('toggleLicenseNode', u.id)} class="w-4 text-gray-400 text-[10px] ${hasChildren ? '' : 'invisible'}">${expanded ? '▾' : '▸'}</button>
              <span class="text-[10px] font-bold text-gray-600 bg-gray-100 border px-1.5 py-0.5 rounded-full">${escapeHtml(u.level)}</span>
              <span class="text-xs font-semibold flex-1">${escapeHtml(u.name)}</span>
              <span class="text-[11px] text-gray-400">${empCount > 0 ? empCount + ' nhân viên' : ''}</span>
              <div class="flex gap-1 opacity-0 group-hover:opacity-100 text-[11px]">
                <button ${dc('openOrgUnitModal', companyId, u.id)} class="px-1.5 py-0.5 rounded hover:bg-brand-100 text-brand-700 font-semibold">+ Con</button>
                <button ${dc('openOrgUnitModal', companyId, u.parentId ?? 'null', u.id)} class="px-1.5 py-0.5 rounded hover:bg-gray-200">✏️</button>
                <button ${dc('deleteOrgUnit', u.id)} class="px-1.5 py-0.5 rounded hover:bg-red-100 text-red-600">🗑️</button>
              </div>
            </div>
            <div class="ml-5 pl-2 border-l border-dashed ${expanded ? '' : 'hidden'}">${renderOrgChildren(companyId, u.id)}</div>
          </div>
        `;
      }).join('');
    }

    function toggleLicenseNode(id) {
      if (licenseExpandedNodes.has(id)) licenseExpandedNodes.delete(id); else licenseExpandedNodes.add(id);
      renderCompanyList();
    }

    function openCompanyModal(id) {
      document.getElementById('companyModalTitle').textContent = id ? 'Sửa công ty' : 'Thêm công ty';
      document.getElementById('companyEditId').value = id || '';
      const c = licenseDB.companies.find(x => x.id === id);
      document.getElementById('companyName').value = c ? c.name : '';
      document.getElementById('companyCode').value = c ? c.code : '';
      document.getElementById('companyType').value = c ? c.companyType : 'KHAC';
      openLicenseModal('companyModal');
    }
    async function saveCompany() {
      const id = document.getElementById('companyEditId').value;
      const name = document.getElementById('companyName').value.trim();
      const code = document.getElementById('companyCode').value.trim();
      const companyType = document.getElementById('companyType').value;
      if (!name || !code) return showToast('Vui lòng nhập đủ Tên và Mã công ty.', 'warning');
      try {
        if (id) {
          await apiFetch(`/api/license/companies/${id}`, { method: 'PUT', body: JSON.stringify({ name, code, companyType }) });
          showToast(`Đã cập nhật công ty "${name}".`, 'success');
        } else {
          await apiFetch('/api/license/companies', { method: 'POST', body: JSON.stringify({ name, code, companyType }) });
          showToast(`Đã thêm công ty "${name}".`, 'success');
        }
        closeLicenseModal('companyModal');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderCompanyList();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function deleteCompany(id) {
      const c = licenseDB.companies.find(x => x.id === id);
      const ok = await showConfirm({ title: 'Xóa công ty', message: `Xóa công ty [${c?.name}]? Chỉ xóa được khi không còn đơn vị trực thuộc.`, danger: true, confirmText: 'Xóa' });
      if (!ok) return;
      try {
        await apiFetch(`/api/license/companies/${id}`, { method: 'DELETE' });
        showToast('Đã xóa công ty.', 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderCompanyList();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    function openOrgUnitModal(companyId, parentId, editId) {
      document.getElementById('orgUnitCompanyId').value = companyId;
      document.getElementById('orgUnitParentId').value = parentId ?? '';
      document.getElementById('orgUnitEditId').value = editId || '';
      const editing = licenseDB.orgUnits.find(x => x.id === editId);
      document.getElementById('orgUnitModalTitle').textContent = editing ? 'Sửa đơn vị' : 'Thêm đơn vị';
      const parentUnit = licenseDB.orgUnits.find(x => x.id === parentId);
      document.getElementById('orgUnitModalSub').textContent = parentUnit
        ? `Đơn vị con của "${parentUnit.name}".`
        : 'Đơn vị cấp cao nhất trong công ty (không có cha).';
      document.getElementById('orgUnitName').value = editing ? editing.name : '';
      document.getElementById('orgUnitLevel').value = editing ? editing.level : (parentUnit ? '' : 'Khối');
      openLicenseModal('orgUnitModal');
    }
    async function saveOrgUnit() {
      const companyId = Number(document.getElementById('orgUnitCompanyId').value);
      const parentRaw = document.getElementById('orgUnitParentId').value;
      const parentId = parentRaw ? Number(parentRaw) : null;
      const editId = document.getElementById('orgUnitEditId').value;
      const name = document.getElementById('orgUnitName').value.trim();
      const level = document.getElementById('orgUnitLevel').value.trim();
      if (!name || !level) return showToast('Vui lòng nhập đủ Tên đơn vị và Cấp.', 'warning');
      try {
        if (editId) {
          await apiFetch(`/api/license/org-units/${editId}`, { method: 'PUT', body: JSON.stringify({ name, level }) });
          showToast(`Đã cập nhật đơn vị "${name}".`, 'success');
        } else {
          await apiFetch('/api/license/org-units', { method: 'POST', body: JSON.stringify({ companyId, parentId, name, level }) });
          if (parentId) licenseExpandedNodes.add(parentId);
          showToast(`Đã thêm đơn vị "${name}".`, 'success');
        }
        closeLicenseModal('orgUnitModal');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderCompanyList();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function deleteOrgUnit(id) {
      const u = licenseDB.orgUnits.find(x => x.id === id);
      const ok = await showConfirm({ title: 'Xóa đơn vị', message: `Xóa đơn vị [${u?.name}]? Chỉ xóa được khi không còn đơn vị con hoặc nhân viên trực thuộc.`, danger: true, confirmText: 'Xóa' });
      if (!ok) return;
      try {
        await apiFetch(`/api/license/org-units/${id}`, { method: 'DELETE' });
        showToast('Đã xóa đơn vị.', 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderCompanyList();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    // --- Danh sách nhân viên ---
    function populateCompanyFilterSelects() {
      const opts = '<option value="">-- Tất cả công ty --</option>' + licenseDB.companies.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
      document.getElementById('empFilterCompany').innerHTML = opts;
      document.getElementById('employeeCompany').innerHTML = '<option value="">-- Chọn công ty --</option>' + licenseDB.companies.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
      onEmpFilterCompanyChange();
      populateOrgUnitSelectFor('employeeCompany', 'employeeOrgUnit');
    }
    function onEmpFilterCompanyChange() {
      const companyId = document.getElementById('empFilterCompany').value;
      const units = companyId ? licenseDB.orgUnits.filter(u => u.companyId === Number(companyId)) : licenseDB.orgUnits;
      document.getElementById('empFilterOrgUnit').innerHTML = '<option value="">-- Tất cả đơn vị --</option>' +
        units.map(u => `<option value="${u.id}">${escapeHtml(orgUnitPath(u.id))}</option>`).join('');
    }
    // Khi đổi bộ lọc Công ty: nạp lại danh sách Đơn vị trực thuộc rồi mới lọc
    // trang lại theo Công ty mới chọn — gộp 2 hành động cũ vốn nối bằng ";"
    // trong 1 onchange= duy nhất.
    function onEmpFilterCompanyChangeAndRerender() {
      onEmpFilterCompanyChange();
      resetPageAndRerender('licenseEmp', 'renderLicenseEmployees');
    }
    function populateOrgUnitSelectFor(companySelectId, orgSelectId) {
      const companyId = document.getElementById(companySelectId).value;
      if (!companyId) {
        document.getElementById(orgSelectId).innerHTML = '<option value="">-- Chọn công ty trước --</option>';
        return;
      }
      const units = licenseDB.orgUnits.filter(u => u.companyId === Number(companyId));
      // (Trực thuộc công ty, không chọn Đơn vị) Luôn có lựa chọn để trống — một
      // số công ty chưa/không chia đơn vị con, để trống thì lưu org_unit_id =
      // NULL thật sự (không tạo đơn vị "ảo" nào), hiển thị trống ở cột Đơn vị.
      document.getElementById(orgSelectId).innerHTML =
        '<option value="">-- Trực thuộc công ty (không chọn đơn vị) --</option>' +
        units.map(u => `<option value="${u.id}">${escapeHtml(orgUnitPath(u.id))}</option>`).join('');
    }

    let selectedEmpIds = new Set();
    function renderLicenseEmployees() {
      const companyId = document.getElementById('empFilterCompany').value;
      const orgUnitId = document.getElementById('empFilterOrgUnit').value;
      const status = document.getElementById('empFilterStatus').value;
      const search = document.getElementById('empFilterSearch').value.trim().toLowerCase();

      let rows = licenseDB.employees.filter(e => {
        if (orgUnitId && e.orgUnitId !== Number(orgUnitId)) return false;
        // Dùng thẳng e.companyId — nhân viên không có đơn vị (orgUnitId null)
        // vẫn phải lọc đúng theo công ty.
        if (companyId && e.companyId !== Number(companyId)) return false;
        // (Lọc Trạng thái) adActive null = chưa khớp AD nào (không kết luận
        // được) — xem mapEmployee()/adActive ở server.js.
        if (status === 'active' && e.adActive !== true) return false;
        if (status === 'disabled' && e.adActive !== false) return false;
        if (status === 'unknown' && e.adActive !== null) return false;
        if (search) {
          const hay = `${e.fullName} ${e.employeeCode || ''} ${e.email || ''}`.toLowerCase();
          if (!hay.includes(search)) return false;
        }
        return true;
      });

      const tbody = document.getElementById('licenseEmpTableBody');
      let pageItems = [];
      if (rows.length === 0) {
        tbody.innerHTML = `<tr><td colspan="9" class="text-center p-4 text-gray-500">Không có nhân viên nào khớp bộ lọc.</td></tr>`;
      } else {
        const pageOffset = (getPaginationState('licenseEmp').page - 1) * getPaginationState('licenseEmp').pageSize;
        pageItems = paginateSlice('licenseEmp', rows);
        tbody.innerHTML = pageItems.map((e, i) => {
          const company = licenseDB.companies.find(c => c.id === e.companyId);
          // (Trạng thái AD) adActive null = không khớp Mã NV với tài khoản AD
          // nào — không kết luận được, không bôi màu. Khớp được (true/false)
          // thì hiện đúng badge + bôi đỏ cả dòng khi đã bị khóa AD, giúp người
          // quản lý License dễ nhận biết nhân viên đã nghỉ còn sót license.
          const statusBadge = e.adActive === null
            ? '<span class="text-[10px] text-gray-400">—</span>'
            : (e.adActive
              ? '<span class="text-[10px] font-bold text-green-700 bg-green-100 px-2 py-0.5 rounded-full whitespace-nowrap">🟢 Đang làm việc</span>'
              : '<span class="text-[10px] font-bold text-red-700 bg-red-100 px-2 py-0.5 rounded-full whitespace-nowrap">🔴 Đã khóa AD</span>');
          const rowClass = e.adActive === false ? 'bg-red-50 hover:bg-red-100' : 'hover:bg-gray-50';
          const emailLockBadge = e.emailLocked ? ' <span title="Đã chặn đồng bộ từ AD, chỉ sửa tay" class="text-[10px]">🔒</span>' : '';
          return `
            <tr class="${rowClass}">
              <td class="border p-2 text-center"><input type="checkbox" class="empSelectCheckbox" value="${e.id}" ${selectedEmpIds.has(e.id) ? 'checked' : ''} ${dchg('onEmpSelectChange')}></td>
              <td class="border p-2">${pageOffset + i + 1}</td>
              <td class="border p-2"><div class="font-bold">${escapeHtml(e.fullName)}</div><div class="text-[11px] text-gray-400">${escapeHtml(e.title || '')}</div></td>
              <td class="border p-2">${escapeHtml(e.employeeCode || '')}</td>
              <td class="border p-2">${escapeHtml(orgUnitPath(e.orgUnitId) || '—')}</td>
              <td class="border p-2">${escapeHtml(company ? company.name : '—')}</td>
              <td class="border p-2">${escapeHtml(e.email || '')}${emailLockBadge}</td>
              <td class="border p-2 text-center">${statusBadge}</td>
              <td class="border p-2 text-center">
                <button ${dc('openEmployeeModal', e.id)} class="px-1.5 py-0.5 rounded hover:bg-gray-200">✏️</button>
                <button ${dc('deleteEmployee', e.id)} class="px-1.5 py-0.5 rounded hover:bg-red-100 text-red-600">🗑️</button>
              </td>
            </tr>
          `;
        }).join('');
      }
      renderPaginationBar('licenseEmpPaginationBox', 'licenseEmp', rows.length, 'renderLicenseEmployees', { itemLabel: 'nhân viên' });
      document.getElementById('empCountHint').textContent = `${rows.length} / ${licenseDB.employees.length} nhân viên`;

      // Chỉ giữ lại lựa chọn của các dòng vẫn còn hiển thị (đổi trang/lọc thì
      // bỏ chọn dòng không còn thấy) — giống hệt cơ chế ở bảng Phân bổ.
      const visibleIds = new Set(pageItems.map(e => e.id));
      selectedEmpIds.forEach(id => { if (!visibleIds.has(id)) selectedEmpIds.delete(id); });
      const allChecked = pageItems.length > 0 && pageItems.every(e => selectedEmpIds.has(e.id));
      const selectAllTh = document.getElementById('thEmpSelectAll');
      if (selectAllTh) { const box = selectAllTh.querySelector('input'); if (box) box.checked = allChecked; }
      updateBulkEmpButtons();
    }

    function onEmpSelectChange() {
      selectedEmpIds.clear();
      const boxes = document.querySelectorAll('.empSelectCheckbox');
      boxes.forEach(cb => { if (cb.checked) selectedEmpIds.add(Number(cb.value)); });
      const selectAllTh = document.getElementById('thEmpSelectAll');
      if (selectAllTh) { const box = selectAllTh.querySelector('input'); if (box) box.checked = boxes.length > 0 && selectedEmpIds.size === boxes.length; }
      updateBulkEmpButtons();
    }

    function toggleSelectAllEmp(checked) {
      document.querySelectorAll('.empSelectCheckbox').forEach(cb => { cb.checked = checked; });
      onEmpSelectChange();
    }

    function updateBulkEmpButtons() {
      const n = selectedEmpIds.size;
      [['btnBulkDeleteEmp', 'bulkDeleteEmpCount'], ['btnBulkLockEmailEmp', 'bulkLockEmailEmpCount'], ['btnBulkUnlockEmailEmp', 'bulkUnlockEmailEmpCount']]
        .forEach(([btnId, countId]) => {
          const btn = document.getElementById(btnId);
          if (!btn) return;
          btn.classList.toggle('hidden', n === 0);
          const countEl = document.getElementById(countId);
          if (countEl) countEl.innerText = n;
        });
    }

    async function bulkDeleteSelectedEmployees() {
      const ids = Array.from(selectedEmpIds);
      if (ids.length === 0) return;
      const ok = await showConfirm({
        title: 'Xóa nhiều nhân viên',
        message: `Xóa ${ids.length} nhân viên đã chọn khỏi module Bản quyền? Nhân viên đang còn giữ license sẽ tự động được bỏ qua (cần thu hồi license trước).`,
        danger: true, confirmText: 'Xóa',
        requiredText: ids.length > 10 ? 'XOA' : null
      });
      if (!ok) return;
      try {
        const result = await apiFetch('/api/license/employees/bulk-delete', { method: 'POST', body: JSON.stringify({ ids }) });
        if (result.skipped && result.skipped.length > 0) {
          showToast(`Đã xóa ${result.deletedCount} nhân viên. Bỏ qua ${result.skipped.length} nhân viên đang giữ license: ${result.skipped.map(s => s.fullName).join(', ')}.`, 'warning');
        } else {
          showToast(`Đã xóa ${result.deletedCount} nhân viên.`, 'success');
        }
        selectedEmpIds.clear();
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderLicenseEmployees();
        renderCompanyList();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    async function bulkSetEmployeeEmailLock(locked) {
      const ids = Array.from(selectedEmpIds);
      if (ids.length === 0) return;
      try {
        const result = await apiFetch('/api/license/employees/bulk-email-lock', { method: 'POST', body: JSON.stringify({ ids, locked }) });
        showToast(locked
          ? `Đã chặn đồng bộ Email từ AD cho ${result.updatedCount} nhân viên — có thể tự sửa tay Email.`
          : `Đã bỏ chặn, ${result.updatedCount} nhân viên sẽ tiếp tục đồng bộ Email theo AD ở lần chạy kế tiếp.`, 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderLicenseEmployees();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    // (Chặn đồng bộ Email từ AD) Ô Email chỉ thật sự readonly khi CẢ 3 đúng:
    // (1) nhân viên khớp 1 tài khoản AD, (2) tài khoản AD đó CÓ email (nếu AD
    // không có email thì đồng bộ sẽ không đụng tới, sửa tay vẫn giữ nguyên —
    // trước đây readonly chỉ xét điều kiện (1), khóa nhầm cả trường hợp AD
    // không có dữ liệu email khiến Admin không sửa tay được), và (3) Admin
    // chưa tick "Chặn đồng bộ" — tick vào là mở khóa sửa tay ngay lập tức,
    // không cần lưu trước mới thấy hiệu lực.
    function applyEmployeeEmailReadonly(e) {
      const emailSyncedFromAd = !!(e && e.adActive !== null && e.adActive !== undefined);
      const adHasEmail = !!(e && e.adEmail);
      const locked = document.getElementById('employeeEmailLocked').checked;
      const readonly = emailSyncedFromAd && adHasEmail && !locked;
      document.getElementById('employeeEmail').readOnly = readonly;
      document.getElementById('employeeEmail').classList.toggle('bg-gray-100', readonly);
      document.getElementById('employeeEmail').classList.toggle('cursor-not-allowed', readonly);
      document.getElementById('employeeEmailAdHint').classList.toggle('hidden', !readonly);
    }
    function onEmployeeEmailLockedChange() {
      const id = document.getElementById('employeeEditId').value;
      const e = id ? licenseDB.employees.find(x => x.id === Number(id)) : null;
      applyEmployeeEmailReadonly(e);
    }
    function openEmployeeModal(id) {
      const e = licenseDB.employees.find(x => x.id === id);
      document.getElementById('employeeModalTitle').textContent = e ? 'Sửa nhân viên' : 'Thêm nhân viên';
      document.getElementById('employeeEditId').value = id || '';
      document.getElementById('employeeName').value = e ? e.fullName : '';
      document.getElementById('employeeTitle').value = e ? (e.title || '') : '';
      document.getElementById('employeeCode').value = e ? (e.employeeCode || '') : '';
      document.getElementById('employeeEmail').value = e ? (e.email || '') : '';
      // (Chặn đồng bộ Email từ AD) e.emailLocked: Admin đã tự tick chặn — ô
      // Email luôn sửa được tay, bất kể có khớp AD hay không (xem
      // email_locked, PUT .../employees/:id, ldapSyncAccounts() ở server.js).
      document.getElementById('employeeEmailLocked').checked = !!(e && e.emailLocked);
      applyEmployeeEmailReadonly(e);
      // (Trực thuộc công ty, không chọn Đơn vị) Dùng thẳng e.companyId — không
      // suy công ty qua orgUnitId nữa vì orgUnitId có thể là null (không có
      // đơn vị nào để tra).
      document.getElementById('employeeCompany').value = e ? (e.companyId || '') : '';
      populateOrgUnitSelectFor('employeeCompany', 'employeeOrgUnit');
      if (e && e.orgUnitId) document.getElementById('employeeOrgUnit').value = e.orgUnitId;
      openLicenseModal('employeeModal');
    }
    async function saveEmployee() {
      const id = document.getElementById('employeeEditId').value;
      const fullName = document.getElementById('employeeName').value.trim();
      const title = document.getElementById('employeeTitle').value.trim();
      const companyId = Number(document.getElementById('employeeCompany').value) || null;
      // (Trực thuộc công ty, không chọn Đơn vị) Đơn vị giờ không bắt buộc —
      // để trống thì server tự gán vào 1 đơn vị gốc đặc biệt của công ty đã
      // chọn (xem populateOrgUnitSelectFor).
      const orgUnitIdRaw = document.getElementById('employeeOrgUnit').value;
      const orgUnitId = orgUnitIdRaw ? Number(orgUnitIdRaw) : null;
      const employeeCode = document.getElementById('employeeCode').value.trim();
      const email = document.getElementById('employeeEmail').value.trim();
      const emailLocked = document.getElementById('employeeEmailLocked').checked;
      if (!fullName || !companyId) return showToast('Vui lòng nhập Họ tên và chọn Công ty.', 'warning');
      try {
        const payload = JSON.stringify({ orgUnitId, companyId, fullName, title, employeeCode, email, emailLocked });
        if (id) {
          await apiFetch(`/api/license/employees/${id}`, { method: 'PUT', body: payload });
          showToast(`Đã cập nhật nhân viên "${fullName}".`, 'success');
        } else {
          await apiFetch('/api/license/employees', { method: 'POST', body: payload });
          showToast(`Đã thêm nhân viên "${fullName}".`, 'success');
        }
        closeLicenseModal('employeeModal');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        populateCompanyFilterSelects();
        renderLicenseEmployees();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function deleteEmployee(id) {
      const e = licenseDB.employees.find(x => x.id === id);
      const ok = await showConfirm({ title: 'Xóa nhân viên', message: `Xóa nhân viên [${e?.fullName}] khỏi module Bản quyền?`, danger: true, confirmText: 'Xóa' });
      if (!ok) return;
      try {
        await apiFetch(`/api/license/employees/${id}`, { method: 'DELETE' });
        showToast('Đã xóa nhân viên.', 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderLicenseEmployees();
        renderCompanyList();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    // --- Danh mục phần mềm ---
    const LICENSE_TYPE_LABELS = { PERPETUAL: 'Vĩnh viễn', TERM: 'Có thời hạn', MAINTENANCE: 'Bảo trì' };
    const LICENSE_TYPE_COLORS = { PERPETUAL: 'bg-green-100 text-green-800', TERM: 'bg-blue-100 text-blue-800', MAINTENANCE: 'bg-amber-100 text-amber-800' };
    function licenseTypeBadge(type) {
      const t = type || 'TERM';
      return `<span class="text-[10px] font-bold px-1.5 py-0.5 rounded-full ${LICENSE_TYPE_COLORS[t] || 'bg-gray-100 text-gray-700'}">${LICENSE_TYPE_LABELS[t] || t}</span>`;
    }
    function renderSoftwareTable() {
      const tbody = document.getElementById('softwareTableBody');
      if (licenseDB.softwareCatalog.length === 0) {
        tbody.innerHTML = `<tr><td colspan="7" class="text-center p-4 text-gray-500">Chưa có phần mềm nào trong danh mục.</td></tr>`;
        return;
      }
      tbody.innerHTML = licenseDB.softwareCatalog.map(s => `
        <tr class="hover:bg-gray-50">
          <td class="border p-2 font-semibold">${escapeHtml(s.name)}</td>
          <td class="border p-2 font-mono">${escapeHtml(s.code)}</td>
          <td class="border p-2 text-center">${licenseTypeBadge(s.licenseType)}</td>
          <td class="border p-2 text-center text-gray-600">${s.licenseType === 'PERPETUAL' ? '—' : (s.defaultDurationMonths ? s.defaultDurationMonths + ' tháng' : '—')}</td>
          <td class="border p-2 text-center text-gray-600">${s.maxAssignees}</td>
          <td class="border p-2 text-center">${s.allowCrossCompanyShare ? '✅' : '—'}</td>
          <td class="border p-2 text-center">
            <button ${dc('openSoftwareModal', s.id)} class="px-1.5 py-0.5 rounded hover:bg-gray-200">✏️</button>
            <button ${dc('deleteSoftware', s.id)} class="px-1.5 py-0.5 rounded hover:bg-red-100 text-red-600">🗑️</button>
          </td>
        </tr>
      `).join('');
    }
    function openSoftwareModal(id) {
      const s = licenseDB.softwareCatalog.find(x => x.id === id);
      document.getElementById('softwareModalTitle').textContent = id ? 'Sửa phần mềm' : 'Thêm phần mềm';
      document.getElementById('softwareEditId').value = id || '';
      document.getElementById('softwareName').value = s ? s.name : '';
      document.getElementById('softwareCode').value = s ? s.code : '';
      document.getElementById('softwareLicenseType').value = s ? s.licenseType : 'TERM';
      document.getElementById('softwareDuration').value = (s && s.defaultDurationMonths) ? s.defaultDurationMonths : '';
      document.getElementById('softwareMaxAssignees').value = s ? s.maxAssignees : 1;
      document.getElementById('softwareAllowCrossCompany').checked = s ? s.allowCrossCompanyShare : false;
      openLicenseModal('softwareModal');
    }
    async function saveSoftware() {
      const id = document.getElementById('softwareEditId').value;
      const name = document.getElementById('softwareName').value.trim();
      const code = document.getElementById('softwareCode').value.trim();
      const licenseType = document.getElementById('softwareLicenseType').value;
      const durationRaw = document.getElementById('softwareDuration').value.trim();
      const defaultDurationMonths = durationRaw ? Number(durationRaw) : null;
      const maxAssigneesRaw = document.getElementById('softwareMaxAssignees').value.trim();
      const maxAssignees = maxAssigneesRaw ? Number(maxAssigneesRaw) : 1;
      const allowCrossCompanyShare = document.getElementById('softwareAllowCrossCompany').checked;
      if (!name || !code) return showToast('Vui lòng nhập đủ Tên và Mã phần mềm.', 'warning');
      if (defaultDurationMonths !== null && (!Number.isInteger(defaultDurationMonths) || defaultDurationMonths < 1 || defaultDurationMonths > 120)) {
        return showToast('Thời hạn mặc định phải là số nguyên từ 1 đến 120 tháng, hoặc để trống.', 'warning');
      }
      if (!Number.isInteger(maxAssignees) || maxAssignees < 1 || maxAssignees > 100) {
        return showToast('Số người tối đa/mã phải là số nguyên từ 1 đến 100.', 'warning');
      }
      const payload = { name, code, licenseType, defaultDurationMonths, maxAssignees, allowCrossCompanyShare };
      try {
        if (id) {
          await apiFetch(`/api/license/software/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
          showToast(`Đã cập nhật phần mềm "${name}".`, 'success');
        } else {
          await apiFetch('/api/license/software', { method: 'POST', body: JSON.stringify(payload) });
          showToast(`Đã thêm phần mềm "${name}".`, 'success');
        }
        closeLicenseModal('softwareModal');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderSoftwareTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function deleteSoftware(id) {
      const s = licenseDB.softwareCatalog.find(x => x.id === id);
      const ok = await showConfirm({ title: 'Xóa phần mềm', message: `Xóa phần mềm [${s?.name}] khỏi danh mục?`, danger: true, confirmText: 'Xóa' });
      if (!ok) return;
      try {
        await apiFetch(`/api/license/software/${id}`, { method: 'DELETE' });
        showToast('Đã xóa phần mềm.', 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderSoftwareTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    // --- Phát hành license (lô mã license) ---
    // Đăng ký đã duyệt và CHƯA PHÁT HÀNH ĐỦ — nguồn duy nhất để chọn phát
    // hành license (Phát hành BẮT BUỘC gắn với 1 đăng ký, không còn phát hành
    // tự do). Một đăng ký có thể phát hành NHIỀU ĐỢT (VD đăng ký 10, đợt 1
    // phát hành 4, đợt 2 phát hành 6 còn lại — mỗi đợt tự chọn Ngày hết hạn
    // riêng) — server chỉ khóa (status chuyển ISSUED, biến mất khỏi đây) khi
    // đã phát hành ĐỦ/VƯỢT số lượng đã duyệt, nên ở đây chỉ cần lọc status.
    function registrationRemaining(r) {
      return r.requestedQuantity - (r.issuedQuantity || 0);
    }
    function issuableRegistrations() {
      return licenseDB.purchaseRegistrations.filter(r => r.status === 'APPROVED');
    }
    function batchRegistrationLabel(r) {
      const round = licenseDB.purchaseRounds.find(x => x.id === r.roundId);
      const item = licenseDB.purchaseRoundItems.find(x => x.id === r.roundItemId);
      const company = licenseDB.companies.find(x => x.id === r.companyId);
      const software = item ? licenseDB.softwareCatalog.find(x => x.id === item.softwareId) : null;
      const typeLabel = round && round.roundType === 'NEW' ? 'Mua mới' : 'Gia hạn';
      const progress = r.issuedQuantity > 0 ? `, đã phát hành ${r.issuedQuantity}, còn lại ${registrationRemaining(r)}` : '';
      return `${round ? round.name : '—'} [${typeLabel}] — ${company ? company.name : '—'} — ${software ? software.name : '—'} (đã duyệt ${r.requestedQuantity}${progress})`;
    }
    function populateBatchSelects() {
      const rows = issuableRegistrations();
      document.getElementById('batchRegistration').innerHTML = rows.length
        ? rows.map(r => `<option value="${r.id}">${escapeHtml(batchRegistrationLabel(r))}</option>`).join('')
        : '<option value="">-- Không có đăng ký nào đã duyệt và chưa phát hành đủ --</option>';
    }
    function onBatchRegistrationChange() {
      const regId = Number(document.getElementById('batchRegistration').value) || null;
      const reg = regId ? licenseDB.purchaseRegistrations.find(r => r.id === regId) : null;
      const infoBox = document.getElementById('batchRegistrationInfo');
      if (!reg) {
        infoBox.classList.add('hidden');
        document.getElementById('batchQuantity').value = '';
        document.getElementById('batchQuantity').max = 5000;
        document.getElementById('batchExpiryDate').value = '';
        return;
      }
      const round = licenseDB.purchaseRounds.find(x => x.id === reg.roundId);
      const item = licenseDB.purchaseRoundItems.find(x => x.id === reg.roundItemId);
      const company = licenseDB.companies.find(x => x.id === reg.companyId);
      const software = item ? licenseDB.softwareCatalog.find(x => x.id === item.softwareId) : null;
      const isNew = !!round && round.roundType === 'NEW';
      infoBox.classList.remove('hidden');
      document.getElementById('batchInfoCompany').textContent = company ? company.name : '—';
      document.getElementById('batchInfoSoftware').textContent = software ? software.name : '—';
      document.getElementById('batchLicenseTypeBadge').innerHTML = software ? licenseTypeBadge(software.licenseType) : '';
      document.getElementById('batchInfoRoundType').textContent = isNew ? 'Mua mới' : 'Gia hạn';
      const currentCount = (company && software) ? currentCodeCount(company.id, software.id) : 0;
      document.getElementById('batchInfoCurrentCount').textContent = currentCount;

      // (Phát hành nhiều đợt) Nếu đăng ký này đã phát hành 1 phần (VD duyệt
      // 10, đợt trước phát hành 4), mặc định điền sẵn đúng số CÒN LẠI (6) —
      // không điền lại full requestedQuantity (10) vì sẽ vượt quá số còn
      // được phép, server sẽ từ chối.
      const remaining = registrationRemaining(reg);
      const progressRow = document.getElementById('batchInfoIssuedProgressRow');
      if (reg.issuedQuantity > 0) {
        progressRow.classList.remove('hidden');
        document.getElementById('batchInfoIssuedProgress').textContent = `${reg.issuedQuantity}/${reg.requestedQuantity} — còn lại ${remaining}`;
      } else {
        progressRow.classList.add('hidden');
      }

      document.getElementById('batchQuantityLabel').textContent = isNew ? 'Số lượng mua thêm' : 'Tổng số lượng mong muốn';
      document.getElementById('batchQuantityHint').textContent = isNew
        ? `Sinh thẳng đúng số lượng này vào kho — không đụng tới mã cũ. Tối đa ${remaining} (số còn chưa phát hành của đăng ký này).`
        : `Nếu số này lớn hơn số đang có, hệ thống chỉ sinh thêm đúng phần chênh lệch — mã cũ đã cấp cho ai vẫn giữ nguyên. Tối đa ${remaining}.`;
      document.getElementById('batchQuantity').value = remaining;
      document.getElementById('batchQuantity').max = remaining;

      const perpetual = !!(software && software.licenseType === 'PERPETUAL');
      document.getElementById('batchExpiryWrap').classList.toggle('hidden', perpetual);
      if (perpetual) {
        document.getElementById('batchExpiryDate').value = '';
      } else if (!isNew && item && item.expiryDate) {
        document.getElementById('batchExpiryDate').value = item.expiryDate;
      } else {
        document.getElementById('batchExpiryDate').value = '';
      }
    }
    function currentCodeCount(companyId, softwareId) {
      return licenseDB.licenseCodes.filter(c => c.companyId === companyId && c.softwareId === softwareId).length;
    }
    // (Hiển thị ngày kiểu Việt Nam) Toàn hệ thống lưu/truyền ngày tháng dạng
    // ISO (YYYY-MM-DD) để <input type="date"> và so sánh chuỗi (sắp xếp, lọc
    // hạn dùng) hoạt động đúng — hàm này CHỈ dùng khi HIỂN THỊ cho người đọc,
    // đổi sang dd/mm/yyyy quen thuộc. KHÔNG áp dụng cho value của
    // input type="date" (phải giữ nguyên ISO để trình duyệt hiểu được) hay
    // bất kỳ chỗ nào còn so sánh/sắp xếp theo chuỗi ngày.
    function fmtDateVN(iso) {
      if (!iso) return '';
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso));
      return m ? `${m[3]}/${m[2]}/${m[1]}` : iso;
    }
    // Hiển thị Ngày hết hạn — license Vĩnh viễn không có ngày hết hạn (null).
    function expiryLabel(expiryDate) {
      return expiryDate ? fmtDateVN(expiryDate) : '<span class="text-green-700 font-semibold">Vĩnh viễn</span>';
    }
    // --- Gán mã license nhiều-nhiều (1 mã có thể gán cho nhiều nhân viên) ---
    function codeAssignments(codeId) {
      return licenseDB.licenseCodeAssignments.filter(a => a.codeId === codeId);
    }
    function codeMaxAssignees(softwareId) {
      const s = licenseDB.softwareCatalog.find(x => x.id === softwareId);
      return (s && s.maxAssignees) || 1;
    }
    // Trả về badge "Cùng công ty" / "Khác công ty" khi 1 mã được gán cho từ 2
    // người trở lên — giúp nhận biết ngay mã nào đang dùng chung khác công ty.
    function codeShareBadge(codeId) {
      const assigns = codeAssignments(codeId);
      if (assigns.length <= 1) return '';
      const companyIds = new Set(assigns.map(a => {
        const emp = licenseDB.employees.find(e => e.id === a.employeeId);
        const unit = emp ? licenseDB.orgUnits.find(u => u.id === emp.orgUnitId) : null;
        return unit ? unit.companyId : null;
      }));
      return companyIds.size <= 1
        ? `<span class="text-[10px] font-bold text-blue-700 bg-blue-100 px-1.5 py-0.5 rounded-full ml-1">Cùng công ty</span>`
        : `<span class="text-[10px] font-bold text-purple-700 bg-purple-100 px-1.5 py-0.5 rounded-full ml-1">Khác công ty</span>`;
    }
function isPerpetualSoftware(softwareId) {
      const s = licenseDB.softwareCatalog.find(x => x.id === softwareId);
      return !!(s && s.licenseType === 'PERPETUAL');
    }
    function openBatchModal() {
      populateBatchSelects();
      document.getElementById('batchIssuedDate').value = new Date().toISOString().slice(0, 10);
      document.getElementById('batchNote').value = '';
      onBatchRegistrationChange();
      openLicenseModal('batchModal');
    }
    async function saveBatch() {
      const registrationId = Number(document.getElementById('batchRegistration').value);
      const quantity = Number(document.getElementById('batchQuantity').value);
      const issuedDate = document.getElementById('batchIssuedDate').value;
      const reg = registrationId ? licenseDB.purchaseRegistrations.find(r => r.id === registrationId) : null;
      const item = reg ? licenseDB.purchaseRoundItems.find(x => x.id === reg.roundItemId) : null;
      const software = item ? licenseDB.softwareCatalog.find(x => x.id === item.softwareId) : null;
      const perpetual = !!(software && software.licenseType === 'PERPETUAL');
      const expiryDate = perpetual ? null : document.getElementById('batchExpiryDate').value;
      const note = document.getElementById('batchNote').value.trim();
      if (!registrationId) return showToast('Vui lòng chọn Đăng ký mua đã duyệt.', 'warning');
      if (!Number.isInteger(quantity) || quantity < 0) return showToast('Số lượng không hợp lệ.', 'warning');
      if (!issuedDate || (!perpetual && !expiryDate)) return showToast('Vui lòng chọn đủ Ngày cấp và Ngày hết hạn.', 'warning');
      try {
        const result = await apiFetch('/api/license/batches', { method: 'POST', body: JSON.stringify({ registrationId, quantity, issuedDate, expiryDate, note }) });
        const parts = [];
        parts.push(result.codesGenerated > 0 ? `Đã sinh thêm ${result.codesGenerated} mã mới (hạn ${expiryDate || 'vĩnh viễn'})` : 'Không sinh mã mới (đã đủ số lượng)');
        if (expiryDate && result.renewedCount > 0) parts.push(`gia hạn ${result.renewedCount} mã cũ đến ${expiryDate}`);
        if (result.keptOldExpiryCount > 0) parts.push(`${result.keptOldExpiryCount} mã cũ (dư ra ngoài số lượng mới) giữ nguyên hạn trước đó — kiểm tra ở tab Phân bổ`);
        showToast(parts.join(', ') + '.', 'success');
        closeLicenseModal('batchModal');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderBatchTable();
        renderAdminRegistrationsTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function deleteBatch(id) {
      const ok = await showConfirm({ title: 'Xóa lượt phát hành', message: 'Xóa lượt phát hành này? Chỉ xóa được khi các mã nó sinh ra chưa được phân bổ cho nhân viên. Đăng ký mua liên quan (nếu có) sẽ trở lại trạng thái Đã duyệt để phát hành lại. Lưu ý: nếu lượt phát hành đã gia hạn ngày hết hạn cho các mã cũ, ngày đó KHÔNG tự động quay lại giá trị trước đó.', danger: true, confirmText: 'Xóa' });
      if (!ok) return;
      try {
        await apiFetch(`/api/license/batches/${id}`, { method: 'DELETE' });
        showToast('Đã xóa lượt phát hành.', 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderBatchTable();
        renderAdminRegistrationsTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    // (Cột "Đơn vị" ở tab Phát hành license) 1 lô phát hành KHÔNG thuộc về
    // đúng 1 đơn vị — mã sinh ra từ lô chỉ gắn Công ty + Phần mềm, còn việc
    // gán mã cho nhân viên nào (và nhân viên đó thuộc đơn vị nào) diễn ra
    // ĐỘC LẬP, SAU đó ở tab Phân bổ, nên 1 lô có thể rải ra nhiều đơn vị khác
    // nhau tùy ai đang giữ mã tại thời điểm xem — không phải lỗi hiển thị.
    // Trả về: '—' nếu chưa có mã nào trong lô được gán cho ai; tên đơn vị nếu
    // TẤT CẢ các mã đang gán đều cùng 1 đơn vị; "N đơn vị" (hover xem đủ danh
    // sách) nếu rải ra nhiều đơn vị khác nhau.
    function batchOrgUnitsLabel(batchId) {
      const codeIds = new Set(licenseDB.licenseCodes.filter(c => c.batchId === batchId).map(c => c.id));
      if (codeIds.size === 0) return '<span class="text-gray-400">—</span>';
      const empIds = [...new Set(licenseDB.licenseCodeAssignments.filter(a => codeIds.has(a.codeId)).map(a => a.employeeId))];
      if (empIds.length === 0) return '<span class="text-gray-400">Chưa gán</span>';
      const unitNames = new Set();
      empIds.forEach(id => {
        const emp = licenseDB.employees.find(e => e.id === id);
        if (!emp) return;
        unitNames.add(emp.orgUnitId ? orgUnitPath(emp.orgUnitId) : '(Chưa phân đơn vị)');
      });
      const names = [...unitNames].filter(Boolean);
      if (names.length === 0) return '<span class="text-gray-400">—</span>';
      if (names.length === 1) return escapeHtml(names[0]);
      return `<span class="text-amber-700 font-semibold cursor-help" title="${escapeJsAttr(names.join(', '))}">${names.length} đơn vị</span>`;
    }
    function renderBatchTable() {
      const tbody = document.getElementById('batchTableBody');
      if (licenseDB.licenseBatches.length === 0) {
        tbody.innerHTML = `<tr><td colspan="10" class="text-center text-gray-500 p-4">Chưa có lượt phát hành nào — bấm "+ Phát hành license" để bắt đầu.</td></tr>`;
        return;
      }
      tbody.innerHTML = licenseDB.licenseBatches.map((b, i) => {
        const company = licenseDB.companies.find(c => c.id === b.companyId);
        const software = licenseDB.softwareCatalog.find(s => s.id === b.softwareId);
        const registration = b.registrationId ? licenseDB.purchaseRegistrations.find(r => r.id === b.registrationId) : null;
        const round = registration ? licenseDB.purchaseRounds.find(r => r.id === registration.roundId) : null;
        return `
          <tr class="hover:bg-gray-50">
            <td class="border p-2">${i + 1}</td>
            <td class="border p-2">${round ? escapeHtml(round.name) : '<span class="text-gray-400">— (trước khi có tính năng Kỳ mua bắt buộc)</span>'}</td>
            <td class="border p-2">${escapeHtml(company ? company.name : '—')}</td>
            <td class="border p-2">${batchOrgUnitsLabel(b.id)}</td>
            <td class="border p-2">${escapeHtml(software ? software.name : '—')}</td>
            <td class="border p-2 text-center">${b.totalQuantity}</td>
            <td class="border p-2 text-center">${b.codesGenerated > 0 ? '+' + b.codesGenerated : '0'}</td>
            <td class="border p-2">${fmtDateVN(b.issuedDate)}</td>
            <td class="border p-2">${expiryLabel(b.expiryDate)}</td>
            <td class="border p-2 text-center"><button ${dc('deleteBatch', b.id)} class="px-1.5 py-0.5 rounded hover:bg-red-100 text-red-600">🗑️</button></td>
          </tr>
        `;
      }).join('');
    }

    // --- Phân bổ (gán / thu hồi 1 mã license cho 1 nhân viên) ---
    // Logic đã thống nhất: Công ty/Khối/Ban/Phòng KHÔNG phải trường dữ liệu
    // riêng của phân bổ — chúng chỉ là bộ lọc để tìm đúng Nhân viên (đơn vị
    // của nhân viên đã cố định sẵn ở danh mục Nhân viên). Các cấp đơn vị được
    // vẽ động theo đúng cây thực tế của công ty đang chọn — công ty nào không
    // có Khối/Ban thì cấp đó tự ẩn hoàn toàn, không giới hạn cứng 3-4 cấp.
    function populateAllocFilterSelects() {
      document.getElementById('allocFilterCompany').innerHTML = '<option value="">-- Tất cả công ty --</option>' +
        licenseDB.companies.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
      document.getElementById('allocFilterSoftware').innerHTML = '<option value="">-- Tất cả phần mềm --</option>' +
        licenseDB.softwareCatalog.map(s => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join('');
    }
    let selectedAllocKeys = new Set();
    function allocKey(codeId, employeeId) { return `${codeId}:${employeeId}`; }

    function renderAllocTable() {
      const companyId = document.getElementById('allocFilterCompany').value;
      const softwareId = document.getElementById('allocFilterSoftware').value;
      const search = document.getElementById('allocFilterSearch').value.trim().toLowerCase();
      const tbody = document.getElementById('allocTableBody');

      // Mỗi lượt gán (1 mã có thể có nhiều lượt) là 1 dòng — company hiển thị
      // là công ty của MÃ (không phải công ty của nhân viên, vì 2 cái có thể
      // khác nhau khi phần mềm cho phép dùng chung khác công ty).
      let rows = licenseDB.licenseCodeAssignments
        .map(a => {
          const code = licenseDB.licenseCodes.find(c => c.id === a.codeId);
          const emp = licenseDB.employees.find(e => e.id === a.employeeId);
          if (!code || !emp) return null;
          return {
            assignment: a, code, emp,
            software: licenseDB.softwareCatalog.find(s => s.id === code.softwareId),
            company: licenseDB.companies.find(x => x.id === code.companyId)
          };
        })
        .filter(Boolean);

      if (companyId) rows = rows.filter(r => r.company && r.company.id === Number(companyId));
      if (softwareId) rows = rows.filter(r => r.software && r.software.id === Number(softwareId));
      if (search) rows = rows.filter(r => `${r.emp.fullName} ${r.code.code}`.toLowerCase().includes(search));

      if (rows.length === 0) {
        tbody.innerHTML = `<tr><td colspan="12" class="text-center text-gray-500 p-4">Chưa có phân bổ nào.</td></tr>`;
        renderPaginationBar('allocTablePaginationBox', 'allocTable', 0, 'renderAllocTable', { itemLabel: 'lượt phân bổ' });
        updateBulkRevokeAllocButton();
        return;
      }
      const pageOffset = (getPaginationState('allocTable').page - 1) * getPaginationState('allocTable').pageSize;
      const pageRows = paginateSlice('allocTable', rows);
      const today = new Date().toISOString().slice(0, 10);
      tbody.innerHTML = pageRows.map((r, i) => {
        let statusHtml;
        if (!r.code.expiryDate) {
          statusHtml = `<span class="text-[10px] font-bold text-success-700 bg-success-100 px-2 py-0.5 rounded-full whitespace-nowrap">Vĩnh viễn</span>`;
        } else if (r.code.expiryDate < today) {
          statusHtml = `<span class="text-[10px] font-bold text-danger-700 bg-danger-100 px-2 py-0.5 rounded-full whitespace-nowrap">Đã hết hạn</span>`;
        } else {
          const daysLeft = Math.ceil((new Date(r.code.expiryDate) - new Date(today)) / 86400000);
          statusHtml = daysLeft <= 30
            ? `<span class="text-[10px] font-bold text-amber-700 bg-amber-100 px-2 py-0.5 rounded-full whitespace-nowrap">Còn ${daysLeft} ngày</span>`
            : `<span class="text-[10px] font-bold text-success-700 bg-success-100 px-2 py-0.5 rounded-full whitespace-nowrap">Còn hạn</span>`;
        }
        const maxAssignees = r.software ? codeMaxAssignees(r.software.id) : 1;
        const usedCount = codeAssignments(r.code.id).length;
        const key = allocKey(r.code.id, r.emp.id);
        return `
          <tr class="hover:bg-gray-50">
            <td class="border p-2 text-center"><input type="checkbox" class="allocSelectCheckbox" value="${escapeJsAttr(key)}" ${selectedAllocKeys.has(key) ? 'checked' : ''} ${dchg('onAllocSelectChange')}></td>
            <td class="border p-2">${pageOffset + i + 1}</td>
            <td class="border p-2">${escapeHtml(r.company ? r.company.name : '—')}</td>
            <td class="border p-2">${escapeHtml(orgUnitPath(r.emp.orgUnitId))}</td>
            <td class="border p-2 font-semibold">${escapeHtml(r.emp.fullName)}</td>
            <td class="border p-2">${escapeHtml(r.emp.title || '—')}</td>
            <td class="border p-2">${escapeHtml(r.software ? r.software.name : '—')}</td>
            <td class="border p-2 font-mono text-[11px] whitespace-nowrap">${escapeHtml(r.code.code)} <span class="text-gray-400">(${usedCount}/${maxAssignees})</span>${codeShareBadge(r.code.id)}</td>
            <td class="border p-2 whitespace-nowrap">${fmtDateVN(r.assignment.assignedAt)}</td>
            <td class="border p-2 whitespace-nowrap">${expiryLabel(r.code.expiryDate)}</td>
            <td class="border p-2 text-center">${statusHtml}</td>
            <td class="border p-2 text-center"><button ${dc('revokeAllocation', r.code.id, r.emp.id)} class="btn-danger-ghost px-1.5 py-0.5 rounded text-[11px] font-semibold whitespace-nowrap">Thu hồi</button></td>
          </tr>
        `;
      }).join('');
      renderPaginationBar('allocTablePaginationBox', 'allocTable', rows.length, 'renderAllocTable', { itemLabel: 'lượt phân bổ' });

      // Chỉ giữ lại lựa chọn của các dòng vẫn còn hiển thị (đổi trang/lọc thì bỏ chọn dòng không còn thấy)
      const visibleKeys = new Set(pageRows.map(r => allocKey(r.code.id, r.emp.id)));
      selectedAllocKeys.forEach(k => { if (!visibleKeys.has(k)) selectedAllocKeys.delete(k); });
      const allChecked = pageRows.length > 0 && pageRows.every(r => selectedAllocKeys.has(allocKey(r.code.id, r.emp.id)));
      const selectAllTh = document.getElementById('thAllocSelectAll');
      if (selectAllTh) { const box = selectAllTh.querySelector('input'); if (box) box.checked = allChecked; }
      updateBulkRevokeAllocButton();
    }

    function onAllocSelectChange() {
      selectedAllocKeys.clear();
      const boxes = document.querySelectorAll('.allocSelectCheckbox');
      boxes.forEach(cb => { if (cb.checked) selectedAllocKeys.add(cb.value); });
      const selectAllTh = document.getElementById('thAllocSelectAll');
      if (selectAllTh) { const box = selectAllTh.querySelector('input'); if (box) box.checked = boxes.length > 0 && selectedAllocKeys.size === boxes.length; }
      updateBulkRevokeAllocButton();
    }

    function toggleSelectAllAlloc(checked) {
      document.querySelectorAll('.allocSelectCheckbox').forEach(cb => { cb.checked = checked; });
      onAllocSelectChange();
    }

    function updateBulkRevokeAllocButton() {
      const btn = document.getElementById('btnBulkRevokeAlloc');
      if (!btn) return;
      btn.classList.toggle('hidden', selectedAllocKeys.size === 0);
      const countEl = document.getElementById('bulkRevokeAllocCount');
      if (countEl) countEl.innerText = selectedAllocKeys.size;
    }

    async function bulkRevokeSelectedAllocations() {
      const keys = Array.from(selectedAllocKeys);
      if (keys.length === 0) return;
      const items = keys.map(k => { const [codeId, employeeId] = k.split(':').map(Number); return { codeId, employeeId }; });

      const ok = await showConfirm({
        title: 'Thu hồi nhiều lượt phân bổ',
        message: keys.length > 10
          ? `Bạn sắp thu hồi ${keys.length} lượt phân bổ cùng lúc. Các slot sẽ trống lại, có thể phân bổ cho người khác.`
          : `Thu hồi ${keys.length} lượt phân bổ đã chọn? Các slot sẽ trống lại, có thể phân bổ cho người khác.`,
        danger: true, confirmText: 'Thu hồi',
        requiredText: keys.length > 10 ? 'THU HOI' : null
      });
      if (!ok) return;

      try {
        const result = await apiFetch('/api/license/codes/unassign-bulk', { method: 'POST', body: JSON.stringify({ items }) });
        showToast(`Đã thu hồi ${result.revokedCount} lượt phân bổ.`, 'success');
        selectedAllocKeys.clear();
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderAllocTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function revokeAllocation(codeId, employeeId) {
      const c = licenseDB.licenseCodes.find(x => x.id === codeId);
      const emp = licenseDB.employees.find(e => e.id === employeeId);
      const ok = await showConfirm({ title: 'Thu hồi license', message: `Thu hồi mã [${c?.code}] khỏi nhân viên [${emp?.fullName}]? Slot sẽ trống lại, có thể phân bổ cho người khác.`, danger: true, confirmText: 'Thu hồi' });
      if (!ok) return;
      try {
        await apiFetch(`/api/license/codes/${codeId}/unassign`, { method: 'POST', body: JSON.stringify({ employeeId }) });
        showToast('Đã thu hồi license.', 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderAllocTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    // --- Sub-tab: Thu hồi theo nhân viên (dùng khi nghỉ việc) — tra cứu theo
    // đúng Mã nhân viên (employeeCode), liệt kê TOÀN BỘ license đang gắn với
    // người này rồi cho thu hồi hàng loạt. Tái sử dụng nguyên endpoint
    // unassign-bulk đã có (cùng endpoint dùng cho "Thu hồi đã chọn" ở tab
    // Phân bổ) — không cần thêm API mới. ---
    let revokeEmpAssignments = [];
    let selectedRevokeEmpKeys = new Set();

    function resetRevokeEmpPanel() {
      document.getElementById('revokeEmpCode').value = '';
      document.getElementById('revokeEmpInfo').innerHTML = '';
      document.getElementById('revokeEmpTableWrap').classList.add('hidden');
      revokeEmpAssignments = [];
      selectedRevokeEmpKeys.clear();
    }

    function lookupEmployeeForRevoke() {
      const code = document.getElementById('revokeEmpCode').value.trim();
      const infoBox = document.getElementById('revokeEmpInfo');
      const wrap = document.getElementById('revokeEmpTableWrap');
      if (!code) { infoBox.innerHTML = ''; wrap.classList.add('hidden'); return; }

      const emp = licenseDB.employees.find(e => (e.employeeCode || '').toLowerCase() === code.toLowerCase());
      if (!emp) {
        infoBox.innerHTML = `<div class="text-xs text-danger-700 bg-danger-100 p-2 rounded">Không tìm thấy nhân viên với mã [${escapeHtml(code)}].</div>`;
        wrap.classList.add('hidden');
        revokeEmpAssignments = [];
        return;
      }
      const orgUnit = licenseDB.orgUnits.find(u => u.id === emp.orgUnitId);
      const company = orgUnit ? licenseDB.companies.find(c => c.id === orgUnit.companyId) : null;
      infoBox.innerHTML = `<div class="text-xs bg-gray-50 border rounded p-2">
        <span class="font-bold text-gray-800">${escapeHtml(emp.fullName)}</span>
        ${emp.title ? `<span class="text-gray-500"> — ${escapeHtml(emp.title)}</span>` : ''}
        <span class="text-gray-500 ml-2">${escapeHtml(company ? company.name : '')}${orgUnit ? ' / ' + escapeHtml(orgUnit.name) : ''}</span>
      </div>`;

      revokeEmpAssignments = licenseDB.licenseCodeAssignments
        .filter(a => a.employeeId === emp.id)
        .map(a => {
          const licCode = licenseDB.licenseCodes.find(c => c.id === a.codeId);
          if (!licCode) return null;
          return { codeId: licCode.id, employeeId: emp.id, code: licCode, assignment: a, software: licenseDB.softwareCatalog.find(s => s.id === licCode.softwareId) };
        })
        .filter(Boolean);

      selectedRevokeEmpKeys = new Set(revokeEmpAssignments.map(r => allocKey(r.codeId, r.employeeId)));
      wrap.classList.remove('hidden');
      renderRevokeEmpTable();
    }

    function renderRevokeEmpTable() {
      const tbody = document.getElementById('revokeEmpTableBody');
      if (!revokeEmpAssignments.length) {
        tbody.innerHTML = '<tr><td colspan="6" class="text-center text-gray-500 p-4">Nhân viên này chưa được cấp phát phần mềm/license nào.</td></tr>';
      } else {
        tbody.innerHTML = revokeEmpAssignments.map((r, i) => {
          const key = allocKey(r.codeId, r.employeeId);
          return `<tr class="hover:bg-gray-50">
            <td class="border p-2 text-center"><input type="checkbox" class="revokeEmpCheckbox" value="${escapeJsAttr(key)}" ${selectedRevokeEmpKeys.has(key) ? 'checked' : ''} ${dchg('onRevokeEmpSelectChange')}></td>
            <td class="border p-2 text-center">${i + 1}</td>
            <td class="border p-2">${escapeHtml(r.software ? r.software.name : '(không rõ)')}</td>
            <td class="border p-2 whitespace-nowrap">${escapeHtml(r.code.code)}</td>
            <td class="border p-2 whitespace-nowrap">${fmtDateVN(r.assignment.assignedAt)}</td>
            <td class="border p-2 whitespace-nowrap">${expiryLabel(r.code.expiryDate)}</td>
          </tr>`;
        }).join('');
      }
      document.getElementById('revokeEmpSelectAll').checked = revokeEmpAssignments.length > 0 && selectedRevokeEmpKeys.size === revokeEmpAssignments.length;
      document.getElementById('revokeEmpSelectedCount').innerText = selectedRevokeEmpKeys.size;
    }

    function onRevokeEmpSelectChange() {
      const boxes = Array.from(document.querySelectorAll('.revokeEmpCheckbox'));
      selectedRevokeEmpKeys.clear();
      boxes.forEach(cb => { if (cb.checked) selectedRevokeEmpKeys.add(cb.value); });
      document.getElementById('revokeEmpSelectAll').checked = boxes.length > 0 && selectedRevokeEmpKeys.size === boxes.length;
      document.getElementById('revokeEmpSelectedCount').innerText = selectedRevokeEmpKeys.size;
    }

    function toggleSelectAllRevokeEmp(checked) {
      selectedRevokeEmpKeys = checked ? new Set(revokeEmpAssignments.map(r => allocKey(r.codeId, r.employeeId))) : new Set();
      renderRevokeEmpTable();
    }

    async function revokeSelectedForEmployee() {
      const keys = Array.from(selectedRevokeEmpKeys);
      if (keys.length === 0) return showToast('Chưa chọn license nào để thu hồi.', 'warning');
      const items = keys.map(k => { const [codeId, employeeId] = k.split(':').map(Number); return { codeId, employeeId }; });
      const empName = revokeEmpAssignments[0] ? (licenseDB.employees.find(e => e.id === revokeEmpAssignments[0].employeeId) || {}).fullName : '';

      const ok = await showConfirm({
        title: 'Thu hồi license theo nhân viên',
        message: `Thu hồi ${keys.length} license đã chọn của nhân viên [${empName}]? Các slot sẽ trống lại, có thể phân bổ cho người khác.`,
        danger: true, confirmText: 'Thu hồi',
        requiredText: keys.length > 10 ? 'THU HOI' : null
      });
      if (!ok) return;

      try {
        const result = await apiFetch('/api/license/codes/unassign-bulk', { method: 'POST', body: JSON.stringify({ items }) });
        showToast(`Đã thu hồi ${result.revokedCount} license.`, 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        lookupEmployeeForRevoke();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    // --- Tài khoản AD (đồng bộ LDAP, độc lập với đăng nhập LDAP đã có) ---
    // Công ty/Khối phòng ban của tài khoản AD là chuỗi tự do đồng bộ thẳng từ
    // thuộc tính LDAP (không có bảng danh mục riêng) — nên danh sách lựa chọn
    // của 2 bộ lọc này phải suy ra từ chính dữ liệu adAccounts hiện có, không
    // lấy từ licenseDB.companies (đó là danh mục công ty của module License,
    // độc lập và có thể không trùng tên với thuộc tính "company" trên AD).
    function populateAdAccountFilterSelects() {
      const companySel = document.getElementById('adFilterCompany');
      const orgUnitSel = document.getElementById('adFilterOrgUnit');
      const keepCompany = companySel.value;
      const keepOrgUnit = orgUnitSel.value;
      const companies = [...new Set(licenseDB.adAccounts.map(a => a.company).filter(Boolean))].sort();
      const orgUnits = [...new Set(licenseDB.adAccounts.map(a => a.orgUnit).filter(Boolean))].sort();
      companySel.innerHTML = '<option value="">-- Tất cả công ty --</option>' + companies.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
      orgUnitSel.innerHTML = '<option value="">-- Tất cả khối/phòng ban --</option>' + orgUnits.map(o => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`).join('');
      companySel.value = keepCompany;
      orgUnitSel.value = keepOrgUnit;
    }
    function renderAdAccountsTable() {
      const tbody = document.getElementById('adAccountsTableBody');
      const label = document.getElementById('adLastSyncLabel');
      label.textContent = licenseDB.adLastSyncAt ? `Đồng bộ gần nhất: ${new Date(licenseDB.adLastSyncAt).toLocaleString('vi-VN')}` : 'Chưa đồng bộ lần nào.';
      populateAdAccountFilterSelects();

      const search = document.getElementById('adFilterSearch').value.trim().toLowerCase();
      const status = document.getElementById('adFilterStatus').value;
      const company = document.getElementById('adFilterCompany').value;
      const orgUnit = document.getElementById('adFilterOrgUnit').value;
      const rows = licenseDB.adAccounts.filter(a => {
        if (search && !`${a.username} ${a.fullName || ''}`.toLowerCase().includes(search)) return false;
        if (status === 'active' && !a.active) return false;
        if (status === 'disabled' && a.active) return false;
        if (company && a.company !== company) return false;
        if (orgUnit && a.orgUnit !== orgUnit) return false;
        return true;
      });

      if (licenseDB.adAccounts.length === 0) {
        tbody.innerHTML = `<tr><td colspan="8" class="text-center text-gray-500 p-4">Chưa có dữ liệu tài khoản AD — bấm "Đồng bộ ngay" để tải (cần bật đồng bộ AD trong mục Hệ thống trước).</td></tr>`;
        renderPaginationBar('adAccountsPaginationBox', 'adAccounts', 0, 'renderAdAccountsTable', { itemLabel: 'tài khoản' });
        return;
      }
      if (rows.length === 0) {
        tbody.innerHTML = `<tr><td colspan="8" class="text-center text-gray-500 p-4">Không có tài khoản nào khớp bộ lọc.</td></tr>`;
        renderPaginationBar('adAccountsPaginationBox', 'adAccounts', 0, 'renderAdAccountsTable', { itemLabel: 'tài khoản' });
        return;
      }
      const pageOffset = (getPaginationState('adAccounts').page - 1) * getPaginationState('adAccounts').pageSize;
      const pageItems = paginateSlice('adAccounts', rows);
      tbody.innerHTML = pageItems.map((a, i) => `
        <tr class="hover:bg-gray-50">
          <td class="border p-2">${pageOffset + i + 1}</td>
          <td class="border p-2 font-mono">${escapeHtml(a.username)}</td>
          <td class="border p-2">${escapeHtml(a.fullName || '—')}</td>
          <td class="border p-2">${escapeHtml(a.email || '—')}</td>
          <td class="border p-2 text-center">${a.active ? '<span class="text-[10px] font-bold text-green-700 bg-green-100 px-2 py-0.5 rounded-full">Active</span>' : '<span class="text-[10px] font-bold text-red-700 bg-red-100 px-2 py-0.5 rounded-full">Disable</span>'}</td>
          <td class="border p-2">${escapeHtml(a.company || '—')}</td>
          <td class="border p-2">${escapeHtml(a.orgUnit || '—')}</td>
          <td class="border p-2">${a.disabledAt ? fmtDateVN(a.disabledAt) : '—'}</td>
        </tr>
      `).join('');
      renderPaginationBar('adAccountsPaginationBox', 'adAccounts', rows.length, 'renderAdAccountsTable', { itemLabel: 'tài khoản' });
    }
    async function syncAdAccountsNow() {
      try {
        const result = await apiFetch('/api/ad/sync', { method: 'POST' });
        showToast(`Đã đồng bộ AD: ${result.created} mới, ${result.updated} cập nhật (tổng ${result.total}).`, 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderAdAccountsTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    // --- Phân bổ tự động (xử lý hàng loạt nhân viên đang giữ mã đã hết hạn) ---
    function openAutoAllocateModal() {
      document.getElementById('autoAllocCompany').innerHTML = licenseDB.companies.length
        ? licenseDB.companies.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('')
        : '<option value="">-- Chưa có công ty --</option>';
      renderAutoAllocateRows();
      openLicenseModal('autoAllocateModal');
    }
    function expiredAssignmentsForCompany(companyId) {
      const today = new Date().toISOString().slice(0, 10);
      return licenseDB.licenseCodeAssignments
        .map(a => {
          const code = licenseDB.licenseCodes.find(c => c.id === a.codeId);
          if (!code || code.companyId !== companyId || !code.expiryDate || code.expiryDate >= today) return null;
          const emp = licenseDB.employees.find(e => e.id === a.employeeId);
          const software = licenseDB.softwareCatalog.find(s => s.id === code.softwareId);
          if (!emp || !software) return null;
          return { assignment: a, code, emp, software };
        })
        .filter(Boolean);
    }
    function latestBatchExpiryFor(companyId, softwareId) {
      const batches = licenseDB.licenseBatches.filter(b => b.companyId === companyId && b.softwareId === softwareId);
      if (batches.length === 0) return null;
      return batches.reduce((a, b) => (a.id > b.id ? a : b)).expiryDate;
    }
    function renderAutoAllocateRows() {
      const companyId = Number(document.getElementById('autoAllocCompany').value) || null;
      const tbody = document.getElementById('autoAllocateRowsBody');
      const rows = companyId ? expiredAssignmentsForCompany(companyId) : [];
      if (rows.length === 0) {
        tbody.innerHTML = `<tr><td colspan="6" class="text-center text-gray-400 p-3">Không có nhân viên nào đang giữ mã đã hết hạn cho công ty này.</td></tr>`;
        return;
      }
      tbody.innerHTML = rows.map(r => {
        const newExpiry = latestBatchExpiryFor(companyId, r.software.id);
        return `
          <tr>
            <td class="border p-1.5 font-semibold">${escapeHtml(r.emp.fullName)}</td>
            <td class="border p-1.5">${escapeHtml(r.software.name)}</td>
            <td class="border p-1.5 font-mono text-[11px]">${escapeHtml(r.code.code)}</td>
            <td class="border p-1.5 text-red-700 font-semibold">${fmtDateVN(r.code.expiryDate)}</td>
            <td class="border p-1.5 text-green-700">${newExpiry ? fmtDateVN(newExpiry) : '— (chưa có lô mới)'}</td>
            <td class="border p-1.5 text-center">
              <input type="checkbox" data-code-id="${r.code.id}" data-employee-id="${r.emp.id}" class="autoAllocRevokeCheck w-4 h-4">
            </td>
          </tr>
        `;
      }).join('');
    }
    async function saveAutoAllocate() {
      const companyId = Number(document.getElementById('autoAllocCompany').value);
      if (!companyId) return showToast('Vui lòng chọn Công ty.', 'warning');
      const rows = expiredAssignmentsForCompany(companyId);
      if (rows.length === 0) return showToast('Không có gì để xử lý.', 'warning');
      const checkboxes = document.querySelectorAll('.autoAllocRevokeCheck');
      const revokeSet = new Set(Array.from(checkboxes).filter(c => c.checked).map(c => `${c.dataset.codeId}::${c.dataset.employeeId}`));
      const items = rows.map(r => ({
        codeId: r.code.id,
        employeeId: r.emp.id,
        action: revokeSet.has(`${r.code.id}::${r.emp.id}`) ? 'REVOKE' : 'RENEW'
      }));
      try {
        const result = await apiFetch(`/api/license/companies/${companyId}/auto-allocate`, { method: 'POST', body: JSON.stringify({ items }) });
        showToast(`Đã gia hạn ${result.renewedCount} mã, thu hồi ${result.revokedCount} mã.`, 'success');
        closeLicenseModal('autoAllocateModal');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderAllocTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    // --- Cấp phát hàng loạt theo nhân sự (gán mã còn trống cho nhân viên CHƯA
    // có license — khác hẳn "Gia hạn/Thu hồi hàng loạt" ở trên, vốn chỉ xử lý
    // các lượt gán ĐÃ TỒN TẠI bị hết hạn) ---
    function openBulkAllocateModal() {
      document.getElementById('bulkAllocCompany').innerHTML = licenseDB.companies.length
        ? licenseDB.companies.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('')
        : '<option value="">-- Chưa có công ty --</option>';
      document.getElementById('bulkAllocIssuedDate').value = new Date().toISOString().slice(0, 10);
      onBulkAllocScopeChange();
      openLicenseModal('bulkAllocateModal');
    }
    function onBulkAllocScopeChange() {
      const companyId = Number(document.getElementById('bulkAllocCompany').value) || null;

      const softwareSelect = document.getElementById('bulkAllocSoftware');
      const currentSoftware = softwareSelect.value;
      softwareSelect.innerHTML = licenseDB.softwareCatalog.length
        ? licenseDB.softwareCatalog.map(s => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join('')
        : '<option value="">-- Chưa có phần mềm --</option>';
      if (licenseDB.softwareCatalog.some(s => String(s.id) === currentSoftware)) softwareSelect.value = currentSoftware;

      const orgUnitSelect = document.getElementById('bulkAllocOrgUnit');
      const currentOrgUnit = orgUnitSelect.value;
      const companyOrgUnits = companyId ? licenseDB.orgUnits.filter(u => u.companyId === companyId) : [];
      orgUnitSelect.innerHTML = '<option value="">-- Toàn bộ công ty --</option>' +
        companyOrgUnits.map(u => `<option value="${u.id}">${escapeHtml(orgUnitPath(u.id))}</option>`).join('');
      if (companyOrgUnits.some(u => String(u.id) === currentOrgUnit)) orgUnitSelect.value = currentOrgUnit;

      renderBulkAllocPreview();
    }
    // Tính trước (chỉ để xem trước trên giao diện) — server sẽ tự tính lại từ
    // đầu tại thời điểm xác nhận, không tin theo con số client gửi lên.
    function computeBulkAllocScope() {
      const companyId = Number(document.getElementById('bulkAllocCompany').value) || null;
      const softwareId = Number(document.getElementById('bulkAllocSoftware').value) || null;
      const orgUnitId = Number(document.getElementById('bulkAllocOrgUnit').value) || null;
      if (!companyId || !softwareId) return null;

      const scopeOrgUnitIds = new Set(
        orgUnitId ? orgSubtreeIds(orgUnitId) : licenseDB.orgUnits.filter(u => u.companyId === companyId).map(u => u.id)
      );
      // (Trực thuộc công ty, không chọn Đơn vị) Scope toàn công ty (không thu
      // hẹp về 1 đơn vị) phải tính cả nhân viên orgUnitId=null — khớp đúng
      // logic server (POST .../bulk-allocate), nếu không bản xem trước này sẽ
      // báo sai "0 nhân viên" dù server thực ra cấp được.
      const includeNullOrgUnit = !orgUnitId;
      const softwareCodeIds = new Set(licenseDB.licenseCodes.filter(c => c.softwareId === softwareId).map(c => c.id));
      const employeesWithLicense = new Set(
        licenseDB.licenseCodeAssignments.filter(a => softwareCodeIds.has(a.codeId)).map(a => a.employeeId)
      );
      const targetEmployees = licenseDB.employees.filter(e => {
        const inScope = scopeOrgUnitIds.has(e.orgUnitId) || (includeNullOrgUnit && e.orgUnitId === null && e.companyId === companyId);
        return inScope && !employeesWithLicense.has(e.id);
      });

      const maxAssignees = codeMaxAssignees(softwareId);
      let availableSlots = 0;
      licenseDB.licenseCodes.filter(c => c.companyId === companyId && c.softwareId === softwareId).forEach(c => {
        availableSlots += Math.max(0, maxAssignees - codeAssignments(c.id).length);
      });

      return { targetCount: targetEmployees.length, availableSlots };
    }
    function renderBulkAllocPreview() {
      const box = document.getElementById('bulkAllocPreview');
      const scope = computeBulkAllocScope();
      if (!scope) { box.innerHTML = '<span class="text-gray-400">Chọn Công ty và Phần mềm để xem trước.</span>'; return; }
      const { targetCount, availableSlots } = scope;
      if (targetCount === 0) {
        box.innerHTML = `<span class="text-gray-500">Mọi nhân viên trong phạm vi đã chọn đều đã có license phần mềm này.</span>`;
        return;
      }
      const willAssign = Math.min(targetCount, availableSlots);
      const shortage = targetCount - willAssign;
      const surplus = availableSlots - willAssign;
      let html = `<div>Có <b>${targetCount}</b> nhân viên chưa có license, hiện còn <b>${availableSlots}</b> chỗ trống.</div>`;
      html += `<div class="mt-1">Sẽ cấp được cho <b class="text-success-700">${willAssign}</b> người.</div>`;
      if (shortage > 0) {
        html += `<div class="mt-1 text-danger-700 font-semibold">⚠️ Thiếu ${shortage} mã — ${shortage} nhân viên sẽ CHƯA có license, cần phát hành thêm.</div>`;
      }
      if (surplus > 0) {
        html += `<div class="mt-1 text-gray-500">Còn dư ${surplus} mã trong kho sau khi cấp, dành cho nhân viên mới sau này.</div>`;
      }
      box.innerHTML = html;
    }
    async function saveBulkAllocate() {
      const companyId = Number(document.getElementById('bulkAllocCompany').value);
      const softwareId = Number(document.getElementById('bulkAllocSoftware').value);
      const orgUnitId = Number(document.getElementById('bulkAllocOrgUnit').value) || null;
      const issuedDate = document.getElementById('bulkAllocIssuedDate').value;
      if (!companyId) return showToast('Vui lòng chọn Công ty.', 'warning');
      if (!softwareId) return showToast('Vui lòng chọn Phần mềm.', 'warning');
      if (!issuedDate) return showToast('Vui lòng chọn Ngày cấp.', 'warning');
      try {
        const result = await apiFetch(`/api/license/companies/${companyId}/bulk-allocate`, {
          method: 'POST', body: JSON.stringify({ softwareId, orgUnitId, issuedDate })
        });
        closeLicenseModal('bulkAllocateModal');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderAllocTable();
        if (result.shortage.length > 0) {
          showToast(`Đã cấp cho ${result.assignedCount} người. Thiếu ${result.shortage.length} mã: ${result.shortage.map(s => s.fullName).slice(0, 5).join(', ')}${result.shortage.length > 5 ? '...' : ''}.`, 'warning');
        } else {
          showToast(`Đã cấp license cho ${result.assignedCount} nhân viên.${result.leftoverSlots > 0 ? ` Còn dư ${result.leftoverSlots} mã trong kho.` : ''}`, 'success');
        }
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    // ===================== Cấp phát hàng loạt TỪ FILE (đích danh nhân sự,
    // cần duyệt) — khác "Cấp phát hàng loạt theo nhân sự" ở trên (vốn theo
    // PHẠM VI + kho có sẵn, cấp ngay không cần duyệt). =====================
    function downloadBulkAllocTemplateCompany() {
      downloadXlsxFile('mau_cap_phat_theo_cong_ty.xlsx',
        ['ma_nv', 'ho_ten', 'email'],
        [['NV-101', 'Nguyễn Văn Mẫu', 'mau.nv@example.com']]);
    }
    function downloadBulkAllocTemplateOrgUnit() {
      downloadXlsxFile('mau_cap_phat_theo_phong_ban.xlsx',
        ['ma_nv', 'ho_ten', 'ma_cong_ty', 'don_vi', 'email'],
        [['NV-101', 'Nguyễn Văn Mẫu', 'SV', 'Phòng Bán hàng Miền Bắc', 'mau.nv@example.com']]);
    }
    let bafPreviewItems = [];
    let bafRowSeq = 1;
    function onBulkAllocFileScopeChange() {
      const companyId = Number(document.getElementById('bafCompany').value) || null;
      const softwareId = Number(document.getElementById('bafSoftware').value) || null;
      document.getElementById('bafOrgUnit').innerHTML = '<option value="">-- Chọn đơn vị --</option>' +
        (companyId ? licenseDB.orgUnits.filter(u => u.companyId === companyId).map(u => `<option value="${u.id}">${escapeHtml(orgUnitPath(u.id))}</option>`).join('') : '');
      document.getElementById('bafExpiryWrap').classList.toggle('hidden', isPerpetualSoftware(softwareId));
    }
    function onBulkAllocFileModeChange() {
      const mode = document.querySelector('input[name="bafMode"]:checked').value;
      document.getElementById('bafDefaultOrgUnitLabel').textContent = mode === 'COMPANY'
        ? 'Đơn vị (áp dụng cho mọi nhân viên mới trong file)'
        : 'Đơn vị (bắt buộc chọn trước — mọi dòng trong file phải ghi đúng tên đơn vị này, ghi tên đơn vị khác dù có thật cũng bị chặn)';
    }
    function openBulkAllocFileModal() {
      document.getElementById('bafCompany').innerHTML = licenseDB.companies.length
        ? licenseDB.companies.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('')
        : '<option value="">-- Chưa có công ty --</option>';
      document.getElementById('bafSoftware').innerHTML = licenseDB.softwareCatalog.length
        ? licenseDB.softwareCatalog.map(s => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join('')
        : '<option value="">-- Chưa có phần mềm --</option>';
      document.getElementById('bafIssuedDate').value = new Date().toISOString().slice(0, 10);
      document.getElementById('bafExpiryDate').value = '';
      document.querySelector('input[name="bafMode"][value="COMPANY"]').checked = true;
      onBulkAllocFileModeChange();
      onBulkAllocFileScopeChange();
      bafPreviewItems = [];
      bafRowSeq = 1;
      document.getElementById('bafPreviewWrap').classList.add('hidden');
      openLicenseModal('bulkAllocFileModal');
    }
    async function handleBulkAllocFileUpload(e) {
      const file = e.target.files[0];
      if (!file) return;
      const companyId = Number(document.getElementById('bafCompany').value) || null;
      const softwareId = Number(document.getElementById('bafSoftware').value) || null;
      const defaultOrgUnitId = Number(document.getElementById('bafOrgUnit').value) || null;
      const mode = document.querySelector('input[name="bafMode"]:checked').value;
      if (!companyId) { showToast('Vui lòng chọn Công ty trước.', 'warning'); e.target.value = ''; return; }
      if (!softwareId) { showToast('Vui lòng chọn Phần mềm trước.', 'warning'); e.target.value = ''; return; }
      if (mode === 'ORG_UNIT' && !defaultOrgUnitId) { showToast('Vui lòng chọn Đơn vị trước khi tải file lên — mọi dòng trong file phải khớp đúng đơn vị này.', 'warning'); e.target.value = ''; return; }
      try {
        const headerKeys = mode === 'COMPANY' ? ['ma_nv', 'ho_ten', 'email'] : ['ma_nv', 'ho_ten', 'ma_cong_ty', 'don_vi', 'email'];
        const rows = await readXlsxRows(file, headerKeys);
        const company = licenseDB.companies.find(c => c.id === companyId);
        const companyOrgUnitIds = new Set(licenseDB.orgUnits.filter(u => u.companyId === companyId).map(u => u.id));
        const selectedOrgUnit = mode === 'ORG_UNIT' ? licenseDB.orgUnits.find(u => u.id === defaultOrgUnitId) : null;
        const already = new Set(
          licenseDB.licenseCodeAssignments
            .filter(a => { const c = licenseDB.licenseCodes.find(x => x.id === a.codeId); return c && c.softwareId === softwareId; })
            .map(a => a.employeeId)
        );
        bafPreviewItems = rows.filter(r => r.ma_nv && r.ho_ten).map(r => {
          const employeeCode = r.ma_nv.trim();
          const fullName = r.ho_ten.trim();
          const email = (r.email || '').trim() || null;
          const deptLabel = mode === 'ORG_UNIT' ? (r.don_vi || '').trim() || null : null;
          let orgUnitId = null;
          let deptMismatch = false;
          // Đơn vị trong file PHẢI khớp đúng đơn vị đã chọn ở trên (không còn
          // chấp nhận bất kỳ đơn vị có thật nào khác của công ty) — tránh admin
          // định cấp cho đơn vị X nhưng file lại lẫn người của đơn vị Y mà
          // không hay biết, do đơn vị Y tình cờ cũng có thật trong hệ thống.
          if (mode === 'ORG_UNIT' && deptLabel) {
            const matchesSelected = selectedOrgUnit && selectedOrgUnit.name.trim().toLowerCase() === deptLabel.toLowerCase();
            if (matchesSelected) orgUnitId = selectedOrgUnit.id; else deptMismatch = true;
          }
          const companyMismatch = mode === 'ORG_UNIT' && r.ma_cong_ty && company && r.ma_cong_ty.trim().toLowerCase() !== company.code.toLowerCase() && r.ma_cong_ty.trim().toLowerCase() !== company.name.toLowerCase();

          const existing = licenseDB.employees.find(emp => companyOrgUnitIds.has(emp.orgUnitId) && emp.employeeCode && emp.employeeCode.trim().toLowerCase() === employeeCode.toLowerCase());
          let conflictType = null, resolution = null, employeeId = null;
          if (existing) {
            employeeId = existing.id;
            const infoMismatch = existing.fullName.trim() !== fullName || (orgUnitId && orgUnitId !== existing.orgUnitId);
            if (already.has(existing.id)) { conflictType = 'ALREADY_LICENSED'; resolution = 'SKIP'; }
            else if (infoMismatch) { conflictType = 'INFO_MISMATCH'; resolution = 'USE_EXISTING'; }
          }
          // Tên công ty/đơn vị trong file không khớp hệ thống — CHẶN CỨNG bất kể
          // nhân viên mới hay đã tồn tại, không có lựa chọn "tự chọn tay" thay
          // thế, tránh cấp/gán nhầm sang công ty/phòng ban khác chỉ vì gõ sai
          // tên trong file. Phải sửa lại tên trong file rồi tải lại, hoặc bỏ dòng.
          if (companyMismatch || deptMismatch) { conflictType = 'NAME_MISMATCH'; resolution = 'BLOCKED'; }
          return {
            rowKey: bafRowSeq++, employeeCode, fullName, deptLabel, orgUnitId, email,
            employeeId, conflictType, resolution, companyMismatch, deptMismatch
          };
        });
        document.getElementById('bafPreviewWrap').classList.remove('hidden');
        renderBulkAllocFilePreview();
      } catch (err) {
        showToast(err.message || 'Không thể đọc file.', 'danger');
      }
      e.target.value = '';
    }
    function bafOrgUnitOptionsHtml(companyId, selectedId) {
      return '<option value="">-- Chọn đơn vị --</option>' +
        licenseDB.orgUnits.filter(u => u.companyId === companyId).map(u => `<option value="${u.id}" ${u.id === selectedId ? 'selected' : ''}>${escapeHtml(orgUnitPath(u.id))}</option>`).join('');
    }
    function renderBulkAllocFilePreview() {
      const companyId = Number(document.getElementById('bafCompany').value) || null;
      const mode = document.querySelector('input[name="bafMode"]:checked').value;
      const tbody = document.getElementById('bafPreviewRowsBody');
      if (bafPreviewItems.length === 0) {
        tbody.innerHTML = `<tr><td colspan="6" class="text-center text-gray-400 p-3">Không có dòng hợp lệ nào trong file.</td></tr>`;
        document.getElementById('bafPreviewSummary').textContent = '';
        return;
      }
      const newCount = bafPreviewItems.filter(it => !it.employeeId).length;
      const alreadyCount = bafPreviewItems.filter(it => it.conflictType === 'ALREADY_LICENSED').length;
      const mismatchCount = bafPreviewItems.filter(it => it.conflictType === 'INFO_MISMATCH').length;
      const nameMismatchCount = bafPreviewItems.filter(it => it.conflictType === 'NAME_MISMATCH').length;
      document.getElementById('bafPreviewSummary').textContent =
        `${bafPreviewItems.length} dòng — ${newCount} nhân viên mới, ${alreadyCount} đã có license này (mặc định bỏ qua), ${mismatchCount} lệch thông tin hồ sơ` +
        (nameMismatchCount > 0 ? `, ${nameMismatchCount} SAI TÊN CÔNG TY/ĐƠN VỊ (phải sửa file hoặc bỏ dòng trước khi gửi).` : '.');

      const selectedOrgUnitId = mode === 'ORG_UNIT' ? (Number(document.getElementById('bafOrgUnit').value) || null) : null;
      const selectedOrgUnitObj = selectedOrgUnitId ? licenseDB.orgUnits.find(u => u.id === selectedOrgUnitId) : null;
      const selectedOrgUnitName = selectedOrgUnitObj ? orgUnitPath(selectedOrgUnitObj.id) : null;

      tbody.innerHTML = bafPreviewItems.map(it => {
        let statusHtml = '<span class="text-green-700">Hợp lệ</span>';
        if (!it.employeeId) statusHtml = '<span class="text-blue-700 font-semibold">Nhân viên mới</span>';
        if (it.conflictType === 'ALREADY_LICENSED') statusHtml = '<span class="text-amber-700 font-semibold">⚠️ Đã có license này</span>';
        if (it.conflictType === 'INFO_MISMATCH') statusHtml = '<span class="text-amber-700 font-semibold">⚠️ Lệch hồ sơ</span>';
        if (it.conflictType === 'NAME_MISMATCH') {
          const reasons = [];
          if (it.companyMismatch) reasons.push('mã/tên công ty trong file khác công ty đã chọn');
          if (it.deptMismatch) reasons.push(`tên đơn vị "${escapeHtml(it.deptLabel || '')}" không khớp đơn vị đã chọn`);
          statusHtml = `<span class="text-danger-700 font-bold">⛔ SAI TÊN — bị chặn cấp phát</span>` +
            `<br><span class="text-danger-600 text-[11px]">${reasons.join('; ')}. Sửa lại đúng tên trong file rồi tải lại, hoặc bỏ dòng.</span>` +
            (it.deptMismatch && selectedOrgUnitName ? `<br><span class="text-gray-500 text-[11px]">Đơn vị đã chọn: ${escapeHtml(selectedOrgUnitName)} — mọi dòng phải ghi đúng tên này.</span>` : '');
        }

        let actionHtml = '';
        if (it.conflictType === 'NAME_MISMATCH') {
          // Không cho tự chọn tay đơn vị thay thế — bắt buộc sửa đúng tên trong
          // file để tránh cấp/gán nhầm sang công ty/phòng ban khác.
        } else if (it.conflictType === 'ALREADY_LICENSED') {
          actionHtml = `<label class="flex items-center gap-1 text-[11px]"><input type="checkbox" ${it.resolution === 'ALLOCATE_ANYWAY' ? 'checked' : ''} ${dchg('bafUpdateResolution', it.rowKey, LIVE_CHECKED_IF('ALLOCATE_ANYWAY', 'SKIP'))}> Vẫn cấp thêm</label>`;
        } else if (it.conflictType === 'INFO_MISMATCH') {
          actionHtml = `<select ${dchg('bafUpdateResolution', it.rowKey, LIVE_VALUE)} class="border p-1 rounded text-[11px]">
            <option value="USE_EXISTING" ${it.resolution === 'USE_EXISTING' ? 'selected' : ''}>Giữ hồ sơ cũ</option>
            <option value="UPDATE_INFO" ${it.resolution === 'UPDATE_INFO' ? 'selected' : ''}>Cập nhật theo file</option>
          </select>`;
        }
        // Ô tự chọn tay đơn vị chỉ còn ý nghĩa ở chế độ "Theo Công ty" (không có
        // cột đơn vị trong file). Ở "Theo Khối/Phòng/Ban", đơn vị đã bị khoá
        // cứng theo lựa chọn ở trên — cho tự chọn tay ở đây sẽ lách được luật
        // "phải khớp đúng đơn vị đã chọn" vừa thêm.
        if (!it.employeeId && it.conflictType !== 'NAME_MISMATCH' && mode === 'COMPANY') {
          actionHtml += `<select ${dchg('bafUpdateOrgUnit', it.rowKey, LIVE_VALUE_NUM)} class="border p-1 rounded text-[11px] mt-1 block">${bafOrgUnitOptionsHtml(companyId, it.orgUnitId)}</select>`;
        }
        actionHtml += `<button type="button" ${dc('bafRemoveRow', it.rowKey)} class="text-red-500 hover:text-red-700 text-[11px] block mt-1">🗑️ Bỏ dòng</button>`;

        return `
          <tr class="${it.resolution === 'SKIP' ? 'opacity-40' : ''} ${it.conflictType === 'NAME_MISMATCH' ? 'bg-danger-50' : ''}">
            <td class="border p-1.5 font-mono">${escapeHtml(it.employeeCode)}</td>
            <td class="border p-1.5">${escapeHtml(it.fullName)}</td>
            <td class="border p-1.5">${it.orgUnitId ? escapeHtml(orgUnitPath(it.orgUnitId)) : (it.deptLabel ? escapeHtml(it.deptLabel) + ' (chưa khớp)' : '—')}</td>
            <td class="border p-1.5">${escapeHtml(it.email || '—')}</td>
            <td class="border p-1.5">${statusHtml}</td>
            <td class="border p-1.5">${actionHtml}</td>
          </tr>
        `;
      }).join('');
    }
    function bafUpdateResolution(rowKey, value) {
      const it = bafPreviewItems.find(x => x.rowKey === rowKey);
      if (it && it.conflictType !== 'NAME_MISMATCH') it.resolution = value;
      renderBulkAllocFilePreview();
    }
    function bafUpdateOrgUnit(rowKey, orgUnitId) {
      const it = bafPreviewItems.find(x => x.rowKey === rowKey);
      if (it && it.conflictType !== 'NAME_MISMATCH') it.orgUnitId = orgUnitId || null;
      renderBulkAllocFilePreview();
    }
    function bafRemoveRow(rowKey) {
      bafPreviewItems = bafPreviewItems.filter(x => x.rowKey !== rowKey);
      renderBulkAllocFilePreview();
    }
    async function submitBulkAllocFileRequest() {
      const companyId = Number(document.getElementById('bafCompany').value) || null;
      const softwareId = Number(document.getElementById('bafSoftware').value) || null;
      const issuedDate = document.getElementById('bafIssuedDate').value;
      const expiryDate = document.getElementById('bafExpiryDate').value;
      const defaultOrgUnitId = Number(document.getElementById('bafOrgUnit').value) || null;
      if (!companyId) return showToast('Vui lòng chọn Công ty.', 'warning');
      if (!softwareId) return showToast('Vui lòng chọn Phần mềm.', 'warning');
      if (!issuedDate) return showToast('Vui lòng chọn Ngày cấp.', 'warning');
      if (!isPerpetualSoftware(softwareId) && !expiryDate) return showToast('Vui lòng chọn Ngày hết hạn.', 'warning');
      const nameMismatchRows = bafPreviewItems.filter(it => it.conflictType === 'NAME_MISMATCH');
      if (nameMismatchRows.length > 0) {
        return showToast(`Còn ${nameMismatchRows.length} dòng sai tên công ty/đơn vị (mã: ${nameMismatchRows.map(it => it.employeeCode).join(', ')}) — sửa lại đúng tên trong file rồi tải lại, hoặc bỏ dòng, trước khi gửi.`, 'danger');
      }
      const activeItems = bafPreviewItems.filter(it => it.resolution !== 'SKIP');
      if (activeItems.length === 0) return showToast('Không còn dòng nào để gửi — hãy tải file lên trước.', 'warning');
      const missingOrgUnit = activeItems.find(it => !it.employeeId && !it.orgUnitId && !defaultOrgUnitId);
      if (missingOrgUnit) return showToast(`Dòng [${missingOrgUnit.employeeCode}] là nhân viên mới nhưng chưa có Đơn vị — chọn Đơn vị mặc định hoặc chọn đơn vị riêng cho dòng đó.`, 'warning');

      try {
        const items = activeItems.map(it => ({
          employeeCode: it.employeeCode, fullName: it.fullName, deptLabel: it.deptLabel,
          orgUnitId: it.orgUnitId || null, email: it.email, employeeId: it.employeeId,
          conflictType: it.conflictType, resolution: it.resolution
        }));
        await apiFetch('/api/license/bulk-allocation-requests', {
          method: 'POST',
          body: JSON.stringify({ companyId, orgUnitId: defaultOrgUnitId, softwareId, issuedDate, expiryDate: isPerpetualSoftware(softwareId) ? null : expiryDate, items })
        });
        showToast(`Đã gửi yêu cầu cấp phát hàng loạt (${items.length} nhân viên), đang chờ duyệt.`, 'success');
        closeLicenseModal('bulkAllocFileModal');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderBulkAllocRequestsTable();
        switchSubTab('licAlloc', 'requests');
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    function bulkAllocRequestStatusBadge(status) {
      if (status === 'APPROVED') return `<span class="text-[10px] font-bold text-success-700 bg-success-100 px-2 py-0.5 rounded-full whitespace-nowrap">Đã duyệt</span>`;
      if (status === 'REJECTED') return `<span class="text-[10px] font-bold text-danger-700 bg-danger-100 px-2 py-0.5 rounded-full whitespace-nowrap">Từ chối</span>`;
      return `<span class="text-[10px] font-bold text-amber-700 bg-amber-100 px-2 py-0.5 rounded-full whitespace-nowrap">Chờ duyệt</span>`;
    }
    function renderBulkAllocRequestsTable() {
      const tbody = document.getElementById('bulkAllocRequestsTableBody');
      if (!tbody) return;
      const rows = [...(licenseDB.bulkAllocationRequests || [])].sort((a, b) => b.id - a.id);
      setSubTabBadge('licAllocPendingBadge', rows.filter(r => r.status === 'PENDING').length);
      if (rows.length === 0) {
        tbody.innerHTML = `<tr><td colspan="6" class="text-center text-gray-400 p-3">Chưa có yêu cầu nào.</td></tr>`;
        return;
      }
      tbody.innerHTML = rows.map(r => {
        const company = licenseDB.companies.find(c => c.id === r.companyId);
        const orgUnit = r.orgUnitId ? licenseDB.orgUnits.find(u => u.id === r.orgUnitId) : null;
        const software = licenseDB.softwareCatalog.find(s => s.id === r.softwareId);
        const itemCount = (licenseDB.bulkAllocationItems || []).filter(it => it.requestId === r.id).length;
        const isRequester = currentUser && r.requestedBy === currentUser.username;
        const isApprover = !!(currentUser && currentUser.perms && (currentUser.perms.admin || currentUser.perms.licenseApprover));
        const canDecide = r.status === 'PENDING' && !isRequester && isApprover;
        return `
          <tr>
            <td class="border p-2">${escapeHtml(company ? company.name : '—')}${orgUnit ? '<br><span class="text-gray-500">' + escapeHtml(orgUnitPath(orgUnit.id)) + '</span>' : ''}</td>
            <td class="border p-2">${escapeHtml(software ? software.name : '—')}</td>
            <td class="border p-2 text-center">${itemCount}</td>
            <td class="border p-2">${escapeHtml(r.requestedBy)}</td>
            <td class="border p-2">${bulkAllocRequestStatusBadge(r.status)}${r.status === 'PENDING' && isRequester ? '<br><span class="text-[10px] text-gray-400">Chờ người khác duyệt</span>' : ''}</td>
            <td class="border p-2 text-center whitespace-nowrap">
              ${canDecide ? `<button ${dc('approveBulkAllocRequest', r.id)} class="text-green-700 hover:underline mr-2">Duyệt</button><button ${dc('rejectBulkAllocRequest', r.id)} class="text-red-600 hover:underline">Từ chối</button>` : (r.rejectReason ? `<span class="text-gray-500 text-[11px]" title="${escapeHtml(r.rejectReason)}">Lý do từ chối</span>` : '—')}
            </td>
          </tr>
        `;
      }).join('');
    }
    async function approveBulkAllocRequest(id) {
      const ok = await showConfirm({ title: 'Duyệt yêu cầu cấp phát hàng loạt', message: 'Hệ thống sẽ tự động phát hành thêm mã còn thiếu và gán cho từng nhân viên trong yêu cầu này. Tiếp tục?', confirmText: 'Duyệt' });
      if (!ok) return;
      try {
        const result = await apiFetch(`/api/license/bulk-allocation-requests/${id}/approve`, { method: 'POST' });
        showToast(`Đã duyệt: cấp cho ${result.assignedCount} người, bỏ qua ${result.skippedCount}, phát hành thêm ${result.codesGenerated} mã mới.`, 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderBulkAllocRequestsTable();
        renderAllocTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function rejectBulkAllocRequest(id) {
      const reason = await showPrompt({ title: 'Từ chối yêu cầu', message: 'Lý do từ chối (tùy chọn):', placeholder: 'VD: sai danh sách, cần bổ sung...' });
      if (reason === null) return;
      try {
        await apiFetch(`/api/license/bulk-allocation-requests/${id}/reject`, { method: 'POST', body: JSON.stringify({ reason: reason || '' }) });
        showToast('Đã từ chối yêu cầu.', 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderBulkAllocRequestsTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    // --- Kiểm soát: đối chiếu nhân viên đang giữ license với tài khoản AD disable ---
    function renderLicenseControlAutomationBox() {
      const box = document.getElementById('licenseControlAutomationBox');
      const isAdmin = !!(currentUser && currentUser.perms && currentUser.perms.admin);
      box.classList.toggle('hidden', !isAdmin);
      if (!isAdmin) return;
      const cfg = licenseDB.licenseControlConfig || { enabled: false, autoRevoke: false, runHours: [8, 20], extraRecipientEmails: [] };
      document.getElementById('lcAutoEnabled').checked = !!cfg.enabled;
      document.getElementById('lcAutoRevoke').checked = !!cfg.autoRevoke;
      document.getElementById('lcRunHours').value = (cfg.runHours || []).join(', ');
      document.getElementById('lcExtraEmails').value = (cfg.extraRecipientEmails || []).join(', ');
      const state = licenseDB.licenseControlRunState;
      const lastResult = state && state.lastResult;
      document.getElementById('lcLastRunInfo').textContent = lastResult
        ? `Lần chạy gần nhất (${new Date(lastResult.at).toLocaleString('vi-VN')}): ${lastResult.checked} trường hợp, thu hồi ${lastResult.revoked}, đã gửi ${lastResult.emailsSent} email.`
        : 'Chưa có lượt chạy nào (tự động hoặc thủ công).';
    }
    async function saveLicenseControlConfig() {
      const enabled = document.getElementById('lcAutoEnabled').checked;
      const autoRevoke = document.getElementById('lcAutoRevoke').checked;
      const runHours = document.getElementById('lcRunHours').value.split(',').map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n >= 0 && n <= 23);
      const extraRecipientEmails = document.getElementById('lcExtraEmails').value.split(',').map(s => s.trim()).filter(Boolean);
      try {
        const result = await apiFetch('/api/license/control-config', { method: 'PUT', body: JSON.stringify({ enabled, autoRevoke, runHours, extraRecipientEmails }) });
        licenseDB.licenseControlConfig = result.licenseControlConfig;
        showToast('Đã lưu cấu hình Kiểm soát License tự động.', 'success');
        renderLicenseControlAutomationBox();
      } catch (err) { showToast(err.message, 'danger'); }
    }
    async function runLicenseControlCheckNow() {
      if (!confirm('Chạy kiểm tra Kiểm soát License ngay bây giờ? Nếu đang bật "Tự động thu hồi", license của các trường hợp phát hiện được sẽ bị thu hồi thật.')) return;
      try {
        const result = await apiFetch('/api/license/control-check-now', { method: 'POST' });
        showToast(`Đã chạy: ${result.checked} trường hợp, thu hồi ${result.revoked}, gửi ${result.emailsSent} email.`, 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderLicenseControlAutomationBox();
        openControlReportModal();
      } catch (err) { showToast(err.message, 'danger'); }
    }
    function openControlReportModal() {
      renderLicenseControlAutomationBox();
      const disabledEmails = new Map(
        licenseDB.adAccounts.filter(a => !a.active && a.email).map(a => [a.email.toLowerCase(), a])
      );
      const rowsByEmployee = new Map();
      licenseDB.licenseCodeAssignments.forEach(a => {
        const emp = licenseDB.employees.find(e => e.id === a.employeeId);
        if (!emp || !emp.email) return;
        const adAccount = disabledEmails.get(emp.email.toLowerCase());
        if (!adAccount) return;
        const code = licenseDB.licenseCodes.find(c => c.id === a.codeId);
        const company = code ? licenseDB.companies.find(x => x.id === code.companyId) : null;
        const key = emp.id;
        if (!rowsByEmployee.has(key)) rowsByEmployee.set(key, { emp, adAccount, company, count: 0 });
        rowsByEmployee.get(key).count++;
      });
      const rows = Array.from(rowsByEmployee.values());
      const tbody = document.getElementById('controlReportBody');
      tbody.innerHTML = rows.length
        ? rows.map(r => `
            <tr>
              <td class="border p-2">${escapeHtml(r.company ? r.company.name : '—')}</td>
              <td class="border p-2 font-semibold">${escapeHtml(r.emp.fullName)}</td>
              <td class="border p-2">${escapeHtml(r.emp.email)}</td>
              <td class="border p-2 font-mono">${escapeHtml(r.adAccount.username)}</td>
              <td class="border p-2">${r.adAccount.disabledAt ? fmtDateVN(r.adAccount.disabledAt) : '—'}</td>
              <td class="border p-2 text-center">${r.count}</td>
            </tr>
          `).join('')
        : `<tr><td colspan="6" class="text-center text-gray-400 p-3">Không có trường hợp nào — mọi nhân viên đang giữ license đều có tài khoản AD active (hoặc chưa xác định được).</td></tr>`;
      openLicenseModal('controlReportModal');
    }

    // Trả về [id, ...toàn bộ id hậu duệ] — dùng để lọc nhân viên khi người
    // dùng chọn 1 đơn vị ở cấp bất kỳ (bao gồm cả nhân viên gắn ở cấp con).
    function orgSubtreeIds(rootId) {
      const ids = [rootId];
      let frontier = [rootId];
      while (frontier.length) {
        const next = licenseDB.orgUnits.filter(u => frontier.includes(u.parentId)).map(u => u.id);
        ids.push(...next);
        frontier = next;
      }
      return ids;
    }
    // --- Bảng nhiều dòng khi Thêm phân bổ (mỗi dòng: Phần mềm + Mã + Nhân
    // viên + Ngày cấp) — cấp cho nhiều người 1 lượt, gọi API batch xử lý độc
    // lập từng dòng nên 1 dòng lỗi không làm mất các dòng khác. ---
    let allocCreateRows = [];
    let allocCreateRowSeq = 1;
    function employeeLabel(e) {
      const unitPath = orgUnitPath(e.orgUnitId);
      return `${e.fullName}${e.employeeCode ? ' (' + e.employeeCode + ')' : ''}${unitPath ? ' — ' + unitPath : ''}`;
    }
    // (Ô tìm nhân viên gõ-để-tìm) Thay cho <select> liệt kê hết hàng trăm
    // nhân viên (rất khó kéo chọn, nhất là trên di động) — dùng 1
    // <input list="licenseEmpDatalist"> dùng chung, trình duyệt tự lọc gợi ý
    // theo ký tự gõ vào. employeeIdByLabel tra ngược nhãn hiển thị -> id khi
    // người dùng gõ/chọn đúng 1 gợi ý; gõ dở dang không khớp nhãn nào thì coi
    // như chưa chọn (id = null), chặn ở bước lưu như select cũ.
    let employeeIdByLabel = new Map();
    function renderEmployeeDatalist() {
      employeeIdByLabel = new Map(licenseDB.employees.map(e => [employeeLabel(e), e.id]));
      const dl = document.getElementById('licenseEmpDatalist');
      if (dl) dl.innerHTML = licenseDB.employees.map(e => `<option value="${escapeHtml(employeeLabel(e))}">`).join('');
    }
    function renderAllocCreateRows() {
      const tbody = document.getElementById('allocCreateRowsBody');
      if (allocCreateRows.length === 0) {
        tbody.innerHTML = `<tr><td colspan="5" class="text-center text-gray-400 p-3">Chưa có dòng nào — bấm "+ Thêm dòng" để bắt đầu.</td></tr>`;
        return;
      }
      tbody.innerHTML = allocCreateRows.map(row => {
        const maxAssignees = row.softwareId ? codeMaxAssignees(row.softwareId) : 1;
        const codes = row.softwareId
          ? licenseDB.licenseCodes.filter(c => c.softwareId === row.softwareId && codeAssignments(c.id).length < maxAssignees)
          : [];
        return `
          <tr>
            <td class="border p-1.5">
              <select ${dchg('updateAllocCreateRow', row.id, 'softwareId', LIVE_VALUE_NUM)} class="w-full border p-1 rounded text-xs bg-white">
                <option value="">-- Chọn phần mềm --</option>
                ${licenseDB.softwareCatalog.map(s => `<option value="${s.id}" ${s.id === row.softwareId ? 'selected' : ''}>${escapeHtml(s.name)}</option>`).join('')}
              </select>
            </td>
            <td class="border p-1.5">
              <select ${dchg('updateAllocCreateRow', row.id, 'codeId', LIVE_VALUE_NUM)} class="w-full border p-1 rounded text-xs bg-white" ${row.softwareId ? '' : 'disabled'}>
                <option value="">${row.softwareId ? '-- Chọn mã --' : '-- Chọn phần mềm trước --'}</option>
                ${codes.map(c => {
                  const company = licenseDB.companies.find(x => x.id === c.companyId);
                  return `<option value="${c.id}" ${c.id === row.codeId ? 'selected' : ''}>${escapeHtml(c.code)} — ${escapeHtml(company ? company.name : '—')} (${codeAssignments(c.id).length}/${maxAssignees})</option>`;
                }).join('')}
              </select>
            </td>
            <td class="border p-1.5">
              <input type="text" list="licenseEmpDatalist" value="${row.employeeId ? escapeHtml(employeeLabel(licenseDB.employees.find(e => e.id === row.employeeId) || {})) : ''}" placeholder="Gõ tên/mã NV để tìm..." ${din('onAllocRowEmployeeInput', row.id, LIVE_VALUE)} class="w-full border p-1 rounded text-xs">
            </td>
            <td class="border p-1.5">
              <input type="date" value="${row.issuedDate}" ${dchg('updateAllocCreateRow', row.id, 'issuedDate', LIVE_VALUE)} class="w-full border p-1 rounded text-xs">
            </td>
            <td class="border p-1.5 text-center">
              <button type="button" ${dc('removeAllocCreateRow', row.id)} class="text-red-500 hover:text-red-700">🗑️</button>
            </td>
          </tr>
        `;
      }).join('');
    }
    function updateAllocCreateRow(id, field, value) {
      const row = allocCreateRows.find(r => r.id === id);
      if (!row) return;
      row[field] = value;
      if (field === 'softwareId') row.codeId = null;
      renderAllocCreateRows();
    }
    // (Ô tìm nhân viên gõ-để-tìm) Gọi riêng, KHÔNG dùng updateAllocCreateRow —
    // hàm đó render lại cả bảng mỗi lần gọi, mà ô này bắn sự kiện 'input' trên
    // từng phím gõ nên render lại cả bảng mỗi phím sẽ xóa mất focus/con trỏ.
    function onAllocRowEmployeeInput(rowId, text) {
      const row = allocCreateRows.find(r => r.id === rowId);
      if (!row) return;
      row.employeeId = employeeIdByLabel.get(text.trim()) || null;
    }
    function removeAllocCreateRow(id) {
      allocCreateRows = allocCreateRows.filter(r => r.id !== id);
      renderAllocCreateRows();
    }
    function addAllocCreateRow() {
      allocCreateRows.push({ id: allocCreateRowSeq++, softwareId: null, codeId: null, employeeId: null, issuedDate: new Date().toISOString().slice(0, 10) });
      renderAllocCreateRows();
    }
    function openAllocModal() {
      allocCreateRows = [];
      allocCreateRowSeq = 1;
      renderEmployeeDatalist();
      addAllocCreateRow();
      openLicenseModal('allocModal');
    }
    async function saveAllocation() {
      const items = allocCreateRows.map(r => ({ codeId: r.codeId, employeeId: r.employeeId, issuedDate: r.issuedDate }));
      if (items.length === 0) return showToast('Chưa có dòng nào để cấp phát.', 'warning');
      if (items.some(it => !it.codeId || !it.employeeId || !it.issuedDate)) {
        return showToast('Vui lòng điền đủ Phần mềm/Mã/Nhân viên/Ngày cấp cho mọi dòng.', 'warning');
      }
      try {
        const result = await apiFetch('/api/license/allocations/batch', { method: 'POST', body: JSON.stringify({ items }) });
        closeLicenseModal('allocModal');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderAllocTable();
        if (result.failCount > 0) {
          const firstErrors = result.results.filter(r => !r.success).slice(0, 3).map(r => r.error).join('; ');
          showToast(`Đã cấp ${result.successCount}, lỗi ${result.failCount} dòng: ${firstErrors}`, 'warning');
        } else {
          showToast(`Đã cấp phát license cho ${result.successCount} người.`, 'success');
        }
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    // --- Modal "Gán nhiều license cho 1 nhân viên" — chọn 1 nhân viên cố
    // định, thêm nhiều dòng Phần mềm/Mã license bên dưới, gọi CHUNG endpoint
    // batch với allocModal (mỗi dòng chỉ khác nhau ở codeId, employeeId luôn
    // là nhân viên đã chọn). Trạng thái tách riêng khỏi allocCreateRows vì
    // đây là 1 modal khác, không dùng chung lúc nào. ---
    let allocByEmpRows = [];
    let allocByEmpRowSeq = 1;
    let allocByEmpEmployeeId = null;

    function renderAllocByEmpRows() {
      const tbody = document.getElementById('allocByEmpRowsBody');
      if (allocByEmpRows.length === 0) {
        tbody.innerHTML = `<tr><td colspan="4" class="text-center text-gray-400 p-3">Chưa có dòng nào — bấm "+ Thêm dòng" để bắt đầu.</td></tr>`;
        return;
      }
      tbody.innerHTML = allocByEmpRows.map(row => {
        const maxAssignees = row.softwareId ? codeMaxAssignees(row.softwareId) : 1;
        const codes = row.softwareId
          ? licenseDB.licenseCodes.filter(c => c.softwareId === row.softwareId && codeAssignments(c.id).length < maxAssignees)
          : [];
        return `
          <tr>
            <td class="border p-1.5">
              <select ${dchg('updateAllocByEmpRow', row.id, 'softwareId', LIVE_VALUE_NUM)} class="w-full border p-1 rounded text-xs bg-white">
                <option value="">-- Chọn phần mềm --</option>
                ${licenseDB.softwareCatalog.map(s => `<option value="${s.id}" ${s.id === row.softwareId ? 'selected' : ''}>${escapeHtml(s.name)}</option>`).join('')}
              </select>
            </td>
            <td class="border p-1.5">
              <select ${dchg('updateAllocByEmpRow', row.id, 'codeId', LIVE_VALUE_NUM)} class="w-full border p-1 rounded text-xs bg-white" ${row.softwareId ? '' : 'disabled'}>
                <option value="">${row.softwareId ? '-- Chọn mã --' : '-- Chọn phần mềm trước --'}</option>
                ${codes.map(c => {
                  const company = licenseDB.companies.find(x => x.id === c.companyId);
                  return `<option value="${c.id}" ${c.id === row.codeId ? 'selected' : ''}>${escapeHtml(c.code)} — ${escapeHtml(company ? company.name : '—')} (${codeAssignments(c.id).length}/${maxAssignees})</option>`;
                }).join('')}
              </select>
            </td>
            <td class="border p-1.5">
              <input type="date" value="${row.issuedDate}" ${dchg('updateAllocByEmpRow', row.id, 'issuedDate', LIVE_VALUE)} class="w-full border p-1 rounded text-xs">
            </td>
            <td class="border p-1.5 text-center">
              <button type="button" ${dc('removeAllocByEmpRow', row.id)} class="text-red-500 hover:text-red-700">🗑️</button>
            </td>
          </tr>
        `;
      }).join('');
    }
    function updateAllocByEmpRow(id, field, value) {
      const row = allocByEmpRows.find(r => r.id === id);
      if (!row) return;
      row[field] = value;
      if (field === 'softwareId') row.codeId = null;
      renderAllocByEmpRows();
    }
    function removeAllocByEmpRow(id) {
      allocByEmpRows = allocByEmpRows.filter(r => r.id !== id);
      renderAllocByEmpRows();
    }
    function addAllocByEmpRow() {
      allocByEmpRows.push({ id: allocByEmpRowSeq++, softwareId: null, codeId: null, issuedDate: new Date().toISOString().slice(0, 10) });
      renderAllocByEmpRows();
    }
    function onAllocByEmpEmployeeChange(employeeId) {
      allocByEmpEmployeeId = employeeId || null;
    }
    // (Ô tìm nhân viên gõ-để-tìm) Tra ngược nhãn gõ vào -> id qua
    // employeeIdByLabel (đổ lại mỗi lần mở modal, xem renderEmployeeDatalist()) —
    // gõ dở dang/không khớp nhãn nào trong danh sách gợi ý thì coi như chưa
    // chọn (null), chặn ở saveAllocByEmp() như <select> cũ.
    function onAllocByEmpEmployeeInput(text) {
      onAllocByEmpEmployeeChange(employeeIdByLabel.get(text.trim()) || null);
    }
    function openAllocByEmpModal() {
      allocByEmpRows = [];
      allocByEmpRowSeq = 1;
      allocByEmpEmployeeId = null;
      renderEmployeeDatalist();
      document.getElementById('allocByEmpEmployee').value = '';
      addAllocByEmpRow();
      openLicenseModal('allocByEmpModal');
    }
    async function saveAllocByEmp() {
      if (!allocByEmpEmployeeId) return showToast('Vui lòng chọn nhân viên.', 'warning');
      const items = allocByEmpRows.map(r => ({ codeId: r.codeId, employeeId: allocByEmpEmployeeId, issuedDate: r.issuedDate }));
      if (items.length === 0) return showToast('Chưa có dòng nào để cấp phát.', 'warning');
      if (items.some(it => !it.codeId || !it.issuedDate)) {
        return showToast('Vui lòng chọn đủ Phần mềm/Mã license và Ngày cấp cho mọi dòng.', 'warning');
      }
      try {
        const result = await apiFetch('/api/license/allocations/batch', { method: 'POST', body: JSON.stringify({ items }) });
        closeLicenseModal('allocByEmpModal');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderAllocTable();
        if (result.failCount > 0) {
          const firstErrors = result.results.filter(r => !r.success).slice(0, 3).map(r => r.error).join('; ');
          showToast(`Đã cấp ${result.successCount}, lỗi ${result.failCount} dòng: ${firstErrors}`, 'warning');
        } else {
          showToast(`Đã cấp phát ${result.successCount} license cho nhân viên.`, 'success');
        }
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    // --- Tiện ích chung cho Kỳ mua / Đăng ký mua bản quyền ---
    function formatMoney(n) { return Number(n || 0).toLocaleString('vi-VN') + ' ₫'; }

    // --- Ô nhập Đơn giá tự format dấu chấm ngăn cách hàng nghìn khi gõ (VD
    // "100000" -> "100.000") — input phải là type="text" (type="number" của
    // trình duyệt không chấp nhận ký tự không phải số/dấu chấm thập phân nên
    // không thể hiện dấu ngăn cách hàng nghìn). digitsToThousands()/
    // parseThousandsInput() dùng chung ở cả lúc mở form (điền giá trị có sẵn)
    // lẫn lúc lưu (đọc lại số thật, bỏ dấu chấm).
    function digitsToThousands(digits) {
      return digits.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    }
    function parseThousandsInput(str) {
      return Number(String(str || '').replace(/\./g, '')) || 0;
    }
    function onMoneyInputFormat(e) {
      const input = e.target;
      const cursorPos = input.selectionStart;
      const digitsBeforeCursor = input.value.slice(0, cursorPos).replace(/\D/g, '').length;
      const rawDigits = input.value.replace(/\D/g, '');
      input.value = rawDigits ? digitsToThousands(rawDigits) : '';
      let pos = 0, digitsSeen = 0;
      while (pos < input.value.length && digitsSeen < digitsBeforeCursor) {
        if (/\d/.test(input.value[pos])) digitsSeen++;
        pos++;
      }
      input.setSelectionRange(pos, pos);
    }
    function purchaseStatusBadge(status) {
      if (status === 'ISSUED') return `<span class="text-[10px] font-bold text-teal-700 bg-teal-100 px-2 py-0.5 rounded-full whitespace-nowrap">Đã phát hành</span>`;
      if (status === 'APPROVED') return `<span class="text-[10px] font-bold text-success-700 bg-success-100 px-2 py-0.5 rounded-full whitespace-nowrap">Đã duyệt</span>`;
      if (status === 'REJECTED') return `<span class="text-[10px] font-bold text-danger-700 bg-danger-100 px-2 py-0.5 rounded-full whitespace-nowrap">Từ chối</span>`;
      return `<span class="text-[10px] font-bold text-amber-700 bg-amber-100 px-2 py-0.5 rounded-full whitespace-nowrap">Chờ duyệt</span>`;
    }

    // --- Phạm vi (COMPANY/ORG_UNIT) cho Kỳ mua/Kỳ ngân sách: nhãn hiển thị +
    // kiểm tra phạm vi bao trùm company/org-unit nào đó ở phía client (để vẽ
    // badge trạng thái hoàn thành mà không cần gọi thêm API).
    // (L3 - License) Trả về HTML đã escape sẵn — khác với các hàm "Label" khác
    // trong file, kết quả của hàm này luôn được ghép thẳng vào innerHTML ở nơi
    // gọi mà KHÔNG qua escapeHtml() nữa (đã kiểm tra 3 nơi gọi), nên tên công
    // ty/đơn vị chứa mã HTML/script (không giới hạn ký tự khi tạo) trước đây
    // sẽ thực thi được khi hiển thị badge Phạm vi.
    function roundScopeLabel(r) {
      if (!r || !r.scopeType) return null;
      if (r.scopeType === 'COMPANY') {
        const c = licenseDB.companies.find(x => x.id === r.scopeId);
        return c ? `Toàn bộ ${escapeHtml(c.name)}` : null;
      }
      const u = licenseDB.orgUnits.find(x => x.id === r.scopeId);
      if (!u) return null;
      const c = licenseDB.companies.find(x => x.id === u.companyId);
      return `${escapeHtml(u.name)}${c ? ` (${escapeHtml(c.name)})` : ''}`;
    }
    function frontendScopeContainsCompany(scope, targetCompanyId) {
      if (!scope || !scope.type) return true;
      if (scope.type === 'COMPANY') return Number(targetCompanyId) === Number(scope.id);
      const u = licenseDB.orgUnits.find(x => x.id === Number(scope.id));
      return !!u && Number(u.companyId) === Number(targetCompanyId);
    }
    function frontendScopeContainsOrgUnit(scope, targetOrgUnitId) {
      if (!scope || !scope.type) return true;
      if (scope.type === 'ORG_UNIT') return orgSubtreeIds(Number(scope.id)).includes(Number(targetOrgUnitId));
      const u = licenseDB.orgUnits.find(x => x.id === Number(targetOrgUnitId));
      return !!u && Number(u.companyId) === Number(scope.id);
    }
    // Kỳ có phạm vi rõ ràng và mọi hạng mục đã có ít nhất 1 đăng ký/dự trù từ
    // trong phạm vi đó -> "Đã hoàn thành đăng ký". Không có phạm vi (dữ liệu
    // cũ) thì không hiện badge (không có khái niệm "ai phải đăng ký").
    function roundCompletionBadge(round, items, registrations, kind) {
      if (!round.scopeType || items.length === 0) return '';
      const scope = { type: round.scopeType, id: round.scopeId };
      const scopedRegs = registrations.filter(r => r.roundId === round.id &&
        (kind === 'purchase' ? frontendScopeContainsCompany(scope, r.companyId) : frontendScopeContainsOrgUnit(scope, r.orgUnitId)));
      const registeredItemIds = new Set(scopedRegs.map(r => r.roundItemId));
      const isComplete = items.every(i => registeredItemIds.has(i.id));
      return isComplete
        ? `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full text-green-700 bg-green-100">✅ Đã hoàn thành đăng ký</span>`
        : `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full text-amber-700 bg-amber-100">⏳ Chưa hoàn thành đăng ký</span>`;
    }
    // --- Phát hành đăng ký mua (Admin: quản lý Kỳ mua + duyệt đăng ký) ---
    function renderRoundsList() {
      const container = document.getElementById('roundsListContainer');
      const jumpSelect = document.getElementById('purchaseRoundJumpSelect');
      if (jumpSelect) {
        jumpSelect.innerHTML = '<option value="">-- Nhảy tới kỳ --</option>' +
          licenseDB.purchaseRounds.map(r => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join('');
      }
      if (licenseDB.purchaseRounds.length === 0) {
        container.innerHTML = `<div class="text-center text-gray-500 text-sm p-6 border rounded bg-gray-50">Chưa có kỳ mua nào — bấm "+ Tạo kỳ mua mới" để bắt đầu.</div>`;
        return;
      }
      container.innerHTML = licenseDB.purchaseRounds.map(r => {
        const items = licenseDB.purchaseRoundItems.filter(i => i.roundId === r.id);
        const isOpen = r.status === 'OPEN';
        const scopeLabel = roundScopeLabel(r);
        const isExpanded = expandedPurchaseRounds.has(r.id);
        return `
          <div id="purchaseRoundCard_${r.id}" class="bg-white border rounded-lg shadow-sm overflow-hidden">
            <div class="flex justify-between items-center gap-2 px-4 py-3 bg-teal-50 border-b">
              <div class="flex items-center gap-2 flex-wrap cursor-pointer" ${dc('toggleRoundExpand', 'purchase', r.id)}>
                <span class="text-teal-700 font-bold w-3 inline-block">${isExpanded ? '▾' : '▸'}</span>
                <h3 class="font-bold text-teal-900 text-sm">${escapeHtml(r.name)}</h3>
                <span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${isOpen ? 'text-green-700 bg-green-100' : 'text-gray-600 bg-gray-200'}">${isOpen ? 'Đang mở' : 'Đã đóng'}</span>
                <span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${r.roundType === 'NEW' ? 'text-purple-700 bg-purple-100' : 'text-blue-700 bg-blue-100'}">${r.roundType === 'NEW' ? 'Mua mới' : 'Gia hạn'}</span>
                <span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${scopeLabel ? 'text-indigo-700 bg-indigo-100' : 'text-gray-500 bg-gray-100'}">Phạm vi: ${scopeLabel || 'Không giới hạn'}</span>
                <span class="text-[10px] text-gray-500">${items.length} phần mềm</span>
                ${roundCompletionBadge(r, items, licenseDB.purchaseRegistrations, 'purchase')}
              </div>
              <div class="flex gap-1 text-xs">
                ${isOpen ? `<button ${dc('openRoundItemModal', r.id)} class="px-2 py-1 rounded hover:bg-brand-100 font-semibold text-brand-700">+ Thêm phần mềm</button>` : ''}
                <button ${dc('toggleRoundStatus', r.id, `${isOpen ? 'CLOSED' : 'OPEN'}`)} class="px-2 py-1 rounded hover:bg-gray-100 text-gray-700">${isOpen ? '🔒 Đóng kỳ' : '🔓 Mở lại'}</button>
                <button ${dc('deleteRound', r.id, `${escapeJsAttr(r.name)}`)} class="px-2 py-1 rounded hover:bg-danger-100 text-danger-700" title="Xóa cả kỳ mua này (chỉ xóa được khi chưa có đăng ký)">🗑️ Xóa kỳ</button>
              </div>
            </div>
            ${isExpanded ? `
            <div class="p-3">
              ${r.note ? `<p class="text-xs text-gray-500 mb-2">${escapeHtml(r.note)}</p>` : ''}
              ${items.length === 0 ? `<div class="text-xs text-gray-400">Chưa có phần mềm nào trong kỳ này.</div>` : `
                <table class="w-full text-xs border-collapse">
                  <thead><tr class="bg-gray-50 text-left"><th class="border p-1.5">Phần mềm</th><th class="border p-1.5 text-right">Đơn giá</th>${r.roundType === 'NEW' ? '' : '<th class="border p-1.5">Hết hạn</th>'}<th class="border p-1.5 text-center whitespace-nowrap">Thao tác</th></tr></thead>
                  <tbody>
                    ${items.map(i => {
                      const sw = licenseDB.softwareCatalog.find(s => s.id === i.softwareId);
                      const itemRegs = licenseDB.purchaseRegistrations.filter(reg => reg.roundItemId === i.id);
                      // (Phát hành nhiều đợt) Khóa sửa giá ngay khi đã phát hành BẤT KỲ
                      // số lượng nào — không chỉ khi status đã chuyển hẳn ISSUED (đủ
                      // 100%) — tránh đổi giá giữa 2 đợt phát hành của cùng 1 đăng ký
                      // (đợt 1 đã phát hành theo giá cũ, đợt 2 sau đó lại tính theo giá
                      // vừa sửa, gây lệch giá giữa 2 đợt của cùng 1 lần mua).
                      const hasIssued = itemRegs.some(reg => reg.status === 'ISSUED' || reg.issuedQuantity > 0);
                      const hasAnyReg = itemRegs.length > 0;
                      // Đã có đăng ký ISSUED (đã phát hành license theo giá cũ) — khóa
                      // hẳn, không cho sửa nữa (kể cả qua Gửi bổ sung). Có đăng ký
                      // nhưng chưa ISSUED — dùng nút "Gửi bổ sung" (xem POST
                      // .../request-supplement) thay vì Sửa thường (bị PUT chặn).
                      const editBtn = hasIssued
                        ? `<span class="px-1.5 py-0.5 text-gray-300" title="Đã có license phát hành theo giá này — không thể sửa">🔒</span>`
                        : hasAnyReg
                          ? `<button ${dc('openRoundItemSupplementModal', r.id, i.id)} class="px-1.5 py-0.5 rounded hover:bg-amber-100 text-amber-700" title="Gửi bổ sung sửa giá">📋</button>`
                          : `<button ${dc('openRoundItemModal', r.id, i.id)} class="px-1.5 py-0.5 rounded hover:bg-brand-100 text-brand-700">✏️</button>`;
                      return `<tr>
                        <td class="border p-1.5">${escapeHtml(sw ? sw.name : '—')}</td>
                        <td class="border p-1.5 text-right">${formatMoney(i.unitPrice)}</td>
                        ${r.roundType === 'NEW' ? '' : `<td class="border p-1.5">${expiryLabel(i.expiryDate)}</td>`}
                        <td class="border p-1.5 text-center whitespace-nowrap">
                          ${editBtn}
                          <button ${dc('deleteRoundItem', r.id, i.id)} class="px-1.5 py-0.5 rounded hover:bg-red-100 text-red-600">🗑️</button>
                        </td>
                      </tr>`;
                    }).join('')}
                  </tbody>
                </table>
              `}
            </div>` : ''}
          </div>
        `;
      }).join('');
    }
    // --- Bảng nhiều dòng phần mềm khi Tạo kỳ mua mới ---
    let roundCreateRows = [];
    let roundCreateRowSeq = 1;
    function isNewRoundTypeSelected() {
      const el = document.getElementById('roundType');
      return !!el && el.value === 'NEW';
    }
    function onRoundTypeChange() {
      document.getElementById('roundCreateExpiryHeader').classList.toggle('hidden', isNewRoundTypeSelected());
      renderRoundCreateRows();
    }
    function renderRoundCreateRows() {
      const tbody = document.getElementById('roundCreateItemsBody');
      const hint = document.getElementById('roundCreateItemsHint');
      const isNew = isNewRoundTypeSelected();
      if (roundCreateRows.length === 0) {
        tbody.innerHTML = `<tr><td colspan="${isNew ? 3 : 4}" class="text-center text-gray-400 p-3">Chưa có phần mềm nào — bấm "+ Thêm dòng" để bắt đầu.</td></tr>`;
        hint.textContent = '';
        return;
      }
      hint.textContent = `${roundCreateRows.length} phần mềm`;
      tbody.innerHTML = roundCreateRows.map(row => {
        const usedElsewhere = new Set(roundCreateRows.filter(r => r.id !== row.id).map(r => r.softwareId));
        const options = licenseDB.softwareCatalog.filter(s => s.id === row.softwareId || !usedElsewhere.has(s.id));
        const perpetual = isPerpetualSoftware(row.softwareId);
        return `
          <tr>
            <td class="border p-1.5">
              <select ${dchg('updateRoundCreateRow', row.id, 'softwareId', LIVE_VALUE_NUM)} class="w-full border p-1 rounded text-xs bg-white">
                ${options.map(s => `<option value="${s.id}" ${s.id === row.softwareId ? 'selected' : ''}>${escapeHtml(s.name)}</option>`).join('')}
              </select>
            </td>
            <td class="border p-1.5">
              <input type="number" min="0" step="1000" value="${row.unitPrice}" ${din('updateRoundCreateRow', row.id, 'unitPrice', LIVE_VALUE_NUM)} class="w-full border p-1 rounded text-xs">
            </td>
            ${isNew ? '' : `<td class="border p-1.5">
              ${perpetual
                ? `<span class="text-green-700 font-semibold text-xs">Vĩnh viễn</span>`
                : `<input type="date" value="${row.expiryDate || ''}" ${dchg('updateRoundCreateRow', row.id, 'expiryDate', LIVE_VALUE)} class="w-full border p-1 rounded text-xs">`}
            </td>`}
            <td class="border p-1.5 text-center">
              <button type="button" ${dc('removeRoundCreateRow', row.id)} class="text-red-500 hover:text-red-700">🗑️</button>
            </td>
          </tr>
        `;
      }).join('');
    }
    function updateRoundCreateRow(id, field, value) {
      const row = roundCreateRows.find(r => r.id === id);
      if (!row) return;
      row[field] = value;
      if (field === 'softwareId') {
        const sw = licenseDB.softwareCatalog.find(s => s.id === value);
        row.expiryDate = (sw && sw.defaultDurationMonths) ? addMonthsISO(sw.defaultDurationMonths) : row.expiryDate;
        renderRoundCreateRows();
      }
    }
    function removeRoundCreateRow(id) {
      roundCreateRows = roundCreateRows.filter(r => r.id !== id);
      renderRoundCreateRows();
    }
    function addRoundCreateRow() {
      const usedIds = new Set(roundCreateRows.map(r => r.softwareId));
      const next = licenseDB.softwareCatalog.find(s => !usedIds.has(s.id));
      if (!next) { showToast('Đã thêm hết danh mục phần mềm hiện có.', 'warning'); return; }
      const expiryDate = next.defaultDurationMonths ? addMonthsISO(next.defaultDurationMonths) : '';
      roundCreateRows.push({ id: roundCreateRowSeq++, softwareId: next.id, unitPrice: 0, expiryDate });
      renderRoundCreateRows();
    }
    // --- Ô chọn Phạm vi (COMPANY/ORG_UNIT) dùng chung cho 3 form: Tạo kỳ mua
    // ('round'), Tạo kỳ ngân sách ('budgetRound'), Quản lý người dùng ('user').
    function populateScopePicker(prefix) {
      const companyOpts = '<option value="">-- Chọn công ty --</option>' + licenseDB.companies.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
      document.getElementById(`${prefix}ScopeType`).value = '';
      const companySel = document.getElementById(`${prefix}ScopeCompanyId`);
      if (companySel) companySel.innerHTML = companyOpts;
      const orgCompanySel = document.getElementById(`${prefix}ScopeOrgUnitCompanyId`);
      if (orgCompanySel) orgCompanySel.innerHTML = companyOpts;
      const orgUnitSel = document.getElementById(`${prefix}ScopeOrgUnitId`);
      if (orgUnitSel) orgUnitSel.innerHTML = '<option value="">-- Chọn công ty trước --</option>';
      onScopeTypeChange(prefix);
    }
    function onScopeTypeChange(prefix) {
      const type = document.getElementById(`${prefix}ScopeType`).value;
      document.getElementById(`${prefix}ScopeCompanyWrap`).classList.toggle('hidden', type !== 'COMPANY');
      document.getElementById(`${prefix}ScopeOrgUnitWrap`).classList.toggle('hidden', type !== 'ORG_UNIT');
    }
    function onScopeOrgUnitCompanyChange(prefix) {
      const companyId = Number(document.getElementById(`${prefix}ScopeOrgUnitCompanyId`).value) || null;
      const units = companyId ? licenseDB.orgUnits.filter(u => u.companyId === companyId) : [];
      document.getElementById(`${prefix}ScopeOrgUnitId`).innerHTML = units.length
        ? units.map(u => `<option value="${u.id}">${escapeHtml(u.name)}</option>`).join('')
        : '<option value="">-- Không có đơn vị --</option>';
    }
    function getScopePayload(prefix) {
      const type = document.getElementById(`${prefix}ScopeType`).value;
      if (!type) return { scopeType: null, scopeId: null };
      const id = type === 'COMPANY'
        ? Number(document.getElementById(`${prefix}ScopeCompanyId`).value) || null
        : Number(document.getElementById(`${prefix}ScopeOrgUnitId`).value) || null;
      return { scopeType: type, scopeId: id };
    }
    function openRoundModal() {
      document.getElementById('roundName').value = '';
      document.getElementById('roundNote').value = '';
      document.getElementById('roundType').value = 'RENEWAL';
      document.getElementById('roundBudgetRound').innerHTML = '<option value="">-- Không liên kết Kỳ ngân sách --</option>' +
        licenseDB.budgetRounds.map(r => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join('');
      roundCreateRows = [];
      onRoundTypeChange();
      populateScopePicker('round');
      openLicenseModal('roundModal');
    }
    async function saveRound() {
      const name = document.getElementById('roundName').value.trim();
      const note = document.getElementById('roundNote').value.trim();
      const roundType = document.getElementById('roundType').value;
      const budgetRoundId = Number(document.getElementById('roundBudgetRound').value) || null;
      if (!name) return showToast('Vui lòng nhập Tên kỳ mua.', 'warning');
      const invalidRow = roundCreateRows.find(r => (roundType === 'RENEWAL' && !isPerpetualSoftware(r.softwareId) && !r.expiryDate) || r.unitPrice < 0);
      if (invalidRow) return showToast('Vui lòng nhập đủ Đơn giá và Ngày hết hạn cho mọi dòng phần mềm.', 'warning');
      const items = roundCreateRows.map(r => ({ softwareId: r.softwareId, unitPrice: r.unitPrice, expiryDate: (roundType === 'RENEWAL' && !isPerpetualSoftware(r.softwareId)) ? r.expiryDate : null }));
      const { scopeType, scopeId } = getScopePayload('round');
      if (scopeType && !scopeId) return showToast('Vui lòng chọn công ty/đơn vị cho phạm vi.', 'warning');
      try {
        const created = await apiFetch('/api/license/rounds', { method: 'POST', body: JSON.stringify({ name, note, items, budgetRoundId, scopeType, scopeId, roundType }) });
        showToast(`Đã tạo kỳ mua "${name}"${items.length ? ` với ${items.length} phần mềm` : ''}.`, 'success');
        closeLicenseModal('roundModal');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        if (created && created.id) expandedPurchaseRounds.add(created.id);
        renderRoundsList();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function toggleRoundStatus(id, status) {
      try {
        await apiFetch(`/api/license/rounds/${id}`, { method: 'PUT', body: JSON.stringify({ status }) });
        showToast(status === 'CLOSED' ? 'Đã đóng kỳ mua.' : 'Đã mở lại kỳ mua.', 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderRoundsList();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function deleteRound(id, name) {
      const ok = await showConfirm({ title: 'Xóa kỳ mua', message: `Xóa hẳn kỳ mua "${name}" (dùng khi tạo nhầm)? Chỉ xóa được nếu kỳ này chưa có công ty nào đăng ký.`, danger: true, confirmText: 'Xóa' });
      if (!ok) return;
      try {
        await apiFetch(`/api/license/rounds/${id}`, { method: 'DELETE' });
        showToast(`Đã xóa kỳ mua "${name}".`, 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderRoundsList();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    // Cộng số tháng vào ngày hôm nay, trả về chuỗi YYYY-MM-DD.
    function addMonthsISO(months) {
      const d = new Date();
      d.setMonth(d.getMonth() + months);
      return d.toISOString().slice(0, 10);
    }
    // Chọn phần mềm đã cấu hình Thời hạn mặc định -> tự tính Ngày hết hạn =
    // hôm nay + số tháng đó. Phần mềm chưa cấu hình thì giữ nguyên, để Admin
    // tự nhập tay như trước.
    function onRoundItemSoftwareChange() {
      const softwareId = Number(document.getElementById('roundItemSoftware').value) || null;
      const sw = softwareId ? licenseDB.softwareCatalog.find(s => s.id === softwareId) : null;
      const hint = document.getElementById('roundItemDurationHint');
      document.getElementById('roundItemLicenseTypeBadge').innerHTML = sw ? licenseTypeBadge(sw.licenseType) : '';
      const perpetual = !!(sw && sw.licenseType === 'PERPETUAL');
      const roundId = Number(document.getElementById('roundItemRoundId').value);
      const round = licenseDB.purchaseRounds.find(r => r.id === roundId);
      const isNewType = round && round.roundType === 'NEW';
      document.getElementById('roundItemExpiryWrap').classList.toggle('hidden', perpetual || isNewType);
      if (perpetual || isNewType) {
        hint.textContent = '';
      } else if (sw && sw.defaultDurationMonths) {
        document.getElementById('roundItemExpiryDate').value = addMonthsISO(sw.defaultDurationMonths);
        hint.textContent = `Tự tính theo thời hạn mặc định của phần mềm này (${sw.defaultDurationMonths} tháng) — vẫn có thể sửa lại.`;
      } else {
        hint.textContent = '';
      }
      refreshRoundItemBudgetPriceRef(roundId, softwareId);
    }
    // Giá ngân sách tham chiếu (chỉ đọc) — tra theo tên phần mềm khớp với dòng
    // Ngân sách (Budget2) đã duyệt đúng năm hiện tại, xem GET
    // /api/license/rounds/:roundId/budget-price-reference. Gọi lại mỗi khi đổi
    // phần mềm/mở modal; lỗi mạng chỉ hiện "—", không chặn việc Thêm/Sửa hạng mục.
    let roundItemBudgetPriceRefSeq = 0;
    async function refreshRoundItemBudgetPriceRef(roundId, softwareId) {
      const field = document.getElementById('roundItemBudgetPriceRef');
      if (!softwareId || !roundId) { field.value = '—'; return; }
      const mySeq = ++roundItemBudgetPriceRefSeq;
      field.value = 'Đang tải...';
      try {
        const result = await apiFetch(`/api/license/rounds/${roundId}/budget-price-reference?softwareId=${softwareId}`);
        if (mySeq !== roundItemBudgetPriceRefSeq) return; // trả lời trễ của lần đổi trước, bỏ qua
        field.value = result.found ? `${formatMoney(result.unitPrice)} (năm ${result.budgetYear})` : 'Không tìm thấy trong Ngân sách';
      } catch (err) {
        if (mySeq !== roundItemBudgetPriceRefSeq) return;
        field.value = '—';
      }
    }
    function openRoundItemModal(roundId, itemId) {
      document.getElementById('roundItemRoundId').value = roundId;
      document.getElementById('roundItemItemId').value = itemId || '';
      const editing = itemId ? licenseDB.purchaseRoundItems.find(i => i.id === itemId) : null;
      const usedSoftwareIds = new Set(licenseDB.purchaseRoundItems.filter(i => i.roundId === roundId && i.id !== itemId).map(i => i.softwareId));
      const options = licenseDB.softwareCatalog.filter(s => !usedSoftwareIds.has(s.id));
      document.getElementById('roundItemSoftware').innerHTML = options.length
        ? options.map(s => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join('')
        : '<option value="">-- Không còn phần mềm nào để thêm --</option>';
      // Sửa: không cho đổi phần mềm (coi như xóa+tạo mới, đã có sẵn đường đó
      // — xem chú thích PUT /api/license/rounds/:roundId/items/:itemId).
      document.getElementById('roundItemSoftware').disabled = !!editing;
      if (editing) document.getElementById('roundItemSoftware').value = editing.softwareId;
      const round = licenseDB.purchaseRounds.find(r => r.id === roundId);
      document.getElementById('roundItemModalTitle').textContent = editing ? 'Sửa hạng mục kỳ mua' : 'Thêm phần mềm vào kỳ mua';
      document.getElementById('roundItemSaveBtn').textContent = editing ? 'Lưu' : 'Thêm';
      openLicenseModal('roundItemModal');
      // onRoundItemSoftwareChange() tự gợi ý Ngày hết hạn theo thời hạn mặc
      // định của phần mềm — chỉ đúng khi THÊM MỚI; khi Sửa, phải ghi đè lại
      // bằng giá trị đã lưu SAU KHI gọi hàm này, nếu không giá trị cũ sẽ bị
      // hàm gợi ý ghi đè mất.
      onRoundItemSoftwareChange();
      document.getElementById('roundItemUnitPrice').value = editing ? String(editing.unitPrice) : '';
      if (editing) document.getElementById('roundItemExpiryDate').value = editing.expiryDate || '';
    }
    async function saveRoundItem() {
      const roundId = Number(document.getElementById('roundItemRoundId').value);
      const itemId = Number(document.getElementById('roundItemItemId').value) || null;
      const softwareId = Number(document.getElementById('roundItemSoftware').value);
      const unitPrice = parseThousandsInput(document.getElementById('roundItemUnitPrice').value);
      const round = licenseDB.purchaseRounds.find(r => r.id === roundId);
      const isNewType = round && round.roundType === 'NEW';
      const perpetual = isPerpetualSoftware(softwareId);
      const expiryDate = (perpetual || isNewType) ? null : document.getElementById('roundItemExpiryDate').value;
      if (!softwareId) return showToast('Vui lòng chọn Phần mềm.', 'warning');
      if (!Number.isFinite(unitPrice) || unitPrice < 0) return showToast('Đơn giá không hợp lệ.', 'warning');
      if (!perpetual && !isNewType && !expiryDate) return showToast('Vui lòng chọn Ngày hết hạn dự kiến.', 'warning');
      try {
        if (itemId) {
          await apiFetch(`/api/license/rounds/${roundId}/items/${itemId}`, { method: 'PUT', body: JSON.stringify({ unitPrice, expiryDate }) });
          showToast('Đã cập nhật hạng mục.', 'success');
        } else {
          await apiFetch(`/api/license/rounds/${roundId}/items`, { method: 'POST', body: JSON.stringify({ softwareId, unitPrice, expiryDate }) });
          showToast('Đã thêm phần mềm vào kỳ mua.', 'success');
        }
        closeLicenseModal('roundItemModal');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderRoundsList();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    // --- Gửi bổ sung sửa giá hạng mục kỳ mua ĐÃ có công ty đăng ký — xem chú
    // thích đầy đủ ở POST /api/license/rounds/:roundId/items/:itemId/request-supplement.
    function openRoundItemSupplementModal(roundId, itemId) {
      const item = licenseDB.purchaseRoundItems.find(i => i.id === itemId);
      if (!item) return;
      const round = licenseDB.purchaseRounds.find(r => r.id === roundId);
      const isNewType = round && round.roundType === 'NEW';
      const perpetual = isPerpetualSoftware(item.softwareId);
      document.getElementById('roundItemSupplementRoundId').value = roundId;
      document.getElementById('roundItemSupplementItemId').value = itemId;
      document.getElementById('roundItemSupplementUnitPrice').value = String(item.unitPrice);
      document.getElementById('roundItemSupplementExpiryWrap').classList.toggle('hidden', perpetual || isNewType);
      document.getElementById('roundItemSupplementExpiryDate').value = item.expiryDate || '';
      document.getElementById('roundItemSupplementReason').value = '';
      openLicenseModal('roundItemSupplementModal');
    }
    async function saveRoundItemSupplement() {
      const roundId = Number(document.getElementById('roundItemSupplementRoundId').value);
      const itemId = Number(document.getElementById('roundItemSupplementItemId').value);
      const item = licenseDB.purchaseRoundItems.find(i => i.id === itemId);
      const round = licenseDB.purchaseRounds.find(r => r.id === roundId);
      const isNewType = round && round.roundType === 'NEW';
      const perpetual = item && isPerpetualSoftware(item.softwareId);
      const unitPrice = parseThousandsInput(document.getElementById('roundItemSupplementUnitPrice').value);
      const expiryDate = (perpetual || isNewType) ? null : document.getElementById('roundItemSupplementExpiryDate').value;
      const reason = document.getElementById('roundItemSupplementReason').value.trim();
      if (!Number.isFinite(unitPrice) || unitPrice < 0) return showToast('Giá mua không hợp lệ.', 'warning');
      if (!perpetual && !isNewType && !expiryDate) return showToast('Vui lòng chọn Ngày hết hạn dự kiến.', 'warning');
      if (!reason) return showToast('Vui lòng nhập lý do sửa giá.', 'warning');
      try {
        const result = await apiFetch(`/api/license/rounds/${roundId}/items/${itemId}/request-supplement`, { method: 'POST', body: JSON.stringify({ unitPrice, expiryDate, reason }) });
        showToast(`Đã cập nhật giá. Chuyển lại chờ duyệt ${result.affectedApproved} đăng ký, cập nhật ${result.affectedPending} đăng ký đang chờ.`, 'success');
        closeLicenseModal('roundItemSupplementModal');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderRoundsList();
        renderAdminRegistrationsTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function deleteRoundItem(roundId, itemId) {
      const ok = await showConfirm({ title: 'Xóa hạng mục', message: 'Xóa phần mềm này khỏi kỳ mua? Chỉ xóa được khi chưa có công ty nào đăng ký.', danger: true, confirmText: 'Xóa' });
      if (!ok) return;
      try {
        await apiFetch(`/api/license/rounds/${roundId}/items/${itemId}`, { method: 'DELETE' });
        showToast('Đã xóa hạng mục.', 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderRoundsList();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    function populateAdminRegFilterSelects() {
      document.getElementById('adminRegFilterRound').innerHTML = '<option value="">-- Chọn kỳ mua --</option>' +
        licenseDB.purchaseRounds.map(r => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join('');
    }
    function renderAdminRegistrationsTable() {
      const roundId = document.getElementById('adminRegFilterRound').value;
      const status = document.getElementById('adminRegFilterStatus').value;
      const tbody = document.getElementById('adminRegistrationsTableBody');
      setSubTabBadge('licRoundsPendingBadge', licenseDB.purchaseRegistrations.filter(r => r.status === 'PENDING').length);
      if (!roundId) {
        tbody.innerHTML = `<tr><td colspan="9" class="text-center text-gray-500 p-6">👆 Chọn 1 Kỳ mua ở trên để xem danh sách đăng ký.</td></tr>`;
        renderPaginationBar('adminRegistrationsPaginationBox', 'adminRegistrations', 0, 'renderAdminRegistrationsTable', { itemLabel: 'đăng ký' });
        licenseRegRenderBulkBar('adminReg');
        return;
      }
      let rows = licenseDB.purchaseRegistrations.slice();
      if (roundId) rows = rows.filter(r => r.roundId === Number(roundId));
      if (status) rows = rows.filter(r => r.status === status);
      if (rows.length === 0) {
        tbody.innerHTML = `<tr><td colspan="9" class="text-center text-gray-500 p-4">Không có đăng ký nào.</td></tr>`;
        renderPaginationBar('adminRegistrationsPaginationBox', 'adminRegistrations', 0, 'renderAdminRegistrationsTable', { itemLabel: 'đăng ký' });
        licenseRegRenderBulkBar('adminReg');
        return;
      }
      const pageOffset = (getPaginationState('adminRegistrations').page - 1) * getPaginationState('adminRegistrations').pageSize;
      const pageRows = paginateSlice('adminRegistrations', rows);
      tbody.innerHTML = pageRows.map((r, i) => {
        const company = licenseDB.companies.find(x => x.id === r.companyId);
        const item = licenseDB.purchaseRoundItems.find(x => x.id === r.roundItemId);
        const software = item ? licenseDB.softwareCatalog.find(s => s.id === item.softwareId) : null;
        const isRequester = currentUser && r.createdBy && r.createdBy === currentUser.username;
        const isApprover = !!(currentUser && currentUser.perms && (currentUser.perms.admin || currentUser.perms.licenseApprover));
        const canDecide = r.status === 'PENDING' && !isRequester && isApprover;
        // (Đính chính) Duyệt đính chính do CHÍNH MÌNH đề xuất cần
        // licenseSelfApprove riêng (độc lập Admin/licenseApprover) — đính
        // chính của người khác vẫn theo đúng quy tắc cũ (Admin/licenseApprover).
        // Từ chối đính chính không chặn tự thao tác (giống hệt rejectRegistration
        // ở trên vốn cũng không chặn) — chỉ cần có quyền duyệt chung.
        const isSelfCorrection = !!(currentUser && r.correctionRequestedBy === currentUser.username);
        const canApproveCorrection = !!r.correctionRequestedBy && (isSelfCorrection ? !!(currentUser.perms && currentUser.perms.licenseSelfApprove) : isApprover);
        const canRejectCorrection = !!r.correctionRequestedBy && isApprover;
        const correctionButtonsHtml = (canApproveCorrection || canRejectCorrection) ? `
                ${canApproveCorrection ? `<button ${dc('approveRegistrationCorrection', r.id)} class="px-1.5 py-0.5 rounded hover:bg-success-50 text-success-700 text-[11px] font-semibold whitespace-nowrap">Duyệt đính chính</button>` : ''}
                ${canRejectCorrection ? `<button ${dc('rejectRegistrationCorrection', r.id)} class="px-1.5 py-0.5 rounded hover:bg-red-100 text-red-600 text-[11px] font-semibold whitespace-nowrap">Từ chối đính chính</button>` : ''}
              ` : '';
        return `
          <tr class="hover:bg-gray-50">
            <td class="border p-2 text-center">${canDecide ? `<input type="checkbox" data-license-reg-check="adminReg" data-id="${r.id}" ${licenseRegSelectedIds.adminReg.has(r.id) ? 'checked' : ''} ${dchg('onLicenseRegRowCheckToggle', 'adminReg', r.id, LIVE_CHECKED)}>` : ''}</td>
            <td class="border p-2">${pageOffset + i + 1}</td>
            <td class="border p-2">${escapeHtml(company ? company.name : '—')}</td>
            <td class="border p-2">${escapeHtml(software ? software.name : '—')}</td>
            <td class="border p-2 text-center">${r.currentQuantity}</td>
            <td class="border p-2 text-center font-semibold">${r.requestedQuantity}</td>
            <td class="border p-2 text-right font-semibold">${formatMoney(r.totalAmount)}</td>
            <td class="border p-2 text-center">${purchaseStatusBadge(r.status)}${r.status === 'APPROVED' && r.issuedQuantity > 0 ? `<br><span class="text-[10px] font-bold text-teal-700">Đã phát hành ${r.issuedQuantity}/${r.requestedQuantity}</span>` : ''}${r.status === 'PENDING' && isRequester ? '<br><span class="text-[10px] text-gray-400">Chờ người khác duyệt</span>' : ''}${r.status === 'PENDING' && r.editRequested ? '<br><span class="text-[10px] font-bold text-blue-600">Đã yêu cầu bổ sung</span>' : ''}${registrationCorrectionPendingHtml(r)}</td>
            <td class="border p-2 text-center whitespace-nowrap">
              ${canDecide ? `
                <button ${dc('approveRegistration', r.id)} class="px-1.5 py-0.5 rounded hover:bg-success-50 text-success-700 text-[11px] font-semibold whitespace-nowrap">Duyệt</button>
                <button ${dc('rejectRegistration', r.id)} class="px-1.5 py-0.5 rounded hover:bg-red-100 text-red-600 text-[11px] font-semibold whitespace-nowrap">Từ chối</button>
                ${!r.editRequested ? `<button ${dc('requestRegistrationSupplement', r.id)} class="px-1.5 py-0.5 rounded hover:bg-blue-50 text-blue-700 text-[11px] font-semibold whitespace-nowrap">Y/c bổ sung</button>` : ''}
              ` : ''}
              ${correctionButtonsHtml}
              ${!canDecide && !correctionButtonsHtml ? '—' : ''}
            </td>
          </tr>
        `;
      }).join('');
      renderPaginationBar('adminRegistrationsPaginationBox', 'adminRegistrations', rows.length, 'renderAdminRegistrationsTable', { itemLabel: 'đăng ký' });
      licenseRegRenderBulkBar('adminReg');
    }
    async function approveRegistration(id) {
      const ok = await showConfirm({ title: 'Duyệt đăng ký', message: 'Duyệt đăng ký mua bản quyền này?', confirmText: 'Duyệt' });
      if (!ok) return;
      try {
        await apiFetch(`/api/license/registrations/${id}/approve`, { method: 'POST' });
        showToast('Đã duyệt đăng ký.', 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderAdminRegistrationsTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function rejectRegistration(id) {
      const ok = await showConfirm({ title: 'Từ chối đăng ký', message: 'Từ chối đăng ký mua bản quyền này?', danger: true, confirmText: 'Từ chối' });
      if (!ok) return;
      try {
        await apiFetch(`/api/license/registrations/${id}/reject`, { method: 'POST' });
        showToast('Đã từ chối đăng ký.', 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderAdminRegistrationsTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    // Đăng ký mua License không có giai đoạn Nháp/Gửi phê duyệt riêng (tạo
    // xong là Chờ duyệt luôn) — đây là cách DUY NHẤT để công ty sửa lại 1
    // đăng ký đã tạo: mở khóa sửa đúng 1 lần (xem POST/PUT .../registrations/:id).
    async function requestRegistrationSupplement(id) {
      const r = licenseDB.purchaseRegistrations.find(x => x.id === id);
      if (!r) return;
      const reason = await showPrompt({
        title: 'Yêu cầu bổ sung thông tin',
        message: 'Nhập nội dung cần công ty đăng ký bổ sung/sửa lại. Đăng ký sẽ được mở khóa sửa đúng 1 lần cho tới khi họ lưu lại.',
        placeholder: 'VD: Bổ sung số lượng đúng theo nhu cầu thực tế...',
        required: true
      });
      if (reason === null) return;
      try {
        await apiFetch(`/api/license/registrations/${id}/request-supplement`, { method: 'POST', body: JSON.stringify({ reason: reason.trim() }) });
        showToast('Đã gửi yêu cầu bổ sung — đăng ký đã được mở khóa sửa.', 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderAdminRegistrationsTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    // Modal sửa dùng chung cho cả đăng ký mua bản quyền lẫn dự trù ngân sách
    // (chỉ mở được khi editRequested = true, xem 2 hàm openXEditModal bên
    // dưới) — chỉ cho sửa số lượng/ghi chú, giống hệt cho phép sửa ở server.
    function openRegistrationEditModal(id) {
      const r = licenseDB.purchaseRegistrations.find(x => x.id === id);
      if (!r) return;
      document.getElementById('registrationEditKind').value = 'purchase';
      document.getElementById('registrationEditId').value = id;
      document.getElementById('registrationEditQuantity').value = r.requestedQuantity;
      document.getElementById('registrationEditNote').value = r.note || '';
      document.getElementById('registrationEditReasonBox').textContent = 'Đăng ký này đã được người duyệt yêu cầu bổ sung — sửa lại số lượng/ghi chú rồi Lưu (chỉ sửa được 1 lần).';
      openLicenseModal('registrationEditModal');
    }
    async function saveRegistrationEdit() {
      const kind = document.getElementById('registrationEditKind').value;
      const id = Number(document.getElementById('registrationEditId').value);
      const requestedQuantity = Number(document.getElementById('registrationEditQuantity').value);
      const note = document.getElementById('registrationEditNote').value.trim();
      if (!Number.isInteger(requestedQuantity) || requestedQuantity < 1 || requestedQuantity > 5000) return showToast('Số lượng phải là số nguyên từ 1 đến 5000.', 'warning');
      const endpoint = kind === 'budget' ? `/api/license/budget-registrations/${id}` : `/api/license/registrations/${id}`;
      try {
        await apiFetch(endpoint, { method: 'PUT', body: JSON.stringify({ requestedQuantity, note }) });
        showToast('Đã lưu lại.', 'success');
        closeLicenseModal('registrationEditModal');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        if (kind === 'budget') renderBudgetRegistrationsTable(); else renderRegistrationsTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    // --- Đính chính đăng ký mua (sửa Đơn giá/Số lượng SAU khi đã phát hành —
    // xem chú thích đầy đủ ở POST /api/license/registrations/:id/request-
    // correction, server.js). Số lượng chỉ sửa được khi CHƯA phát hành đủ
    // (issuedQuantity < requestedQuantity) — ẩn hẳn ô Số lượng mới nếu đã
    // phát hành đủ, tránh người dùng nhập vào rồi bị server từ chối.
    function openRegistrationCorrectionModal(id) {
      const r = licenseDB.purchaseRegistrations.find(x => x.id === id);
      if (!r) return;
      document.getElementById('regCorrId').value = id;
      const issuedQty = r.issuedQuantity || 0;
      const fullyIssued = issuedQty >= r.requestedQuantity;
      document.getElementById('regCorrInfoBox').innerHTML = `
        <div>Đơn giá hiện tại: <strong>${formatMoney(r.unitPrice)}</strong></div>
        <div>Số lượng hiện tại: <strong>${r.requestedQuantity}</strong>${issuedQty > 0 ? ` (đã phát hành ${issuedQty})` : ''}</div>
        ${r.correctionRequestedBy ? `<div class="text-amber-700 font-semibold pt-1 border-t mt-1">⚠️ Đang có 1 đính chính khác chờ duyệt (đề xuất bởi ${escapeHtml(r.correctionRequestedBy)}) — gửi lại sẽ THAY THẾ đề xuất đó.</div>` : ''}
      `;
      document.getElementById('regCorrUnitPrice').value = digitsToThousands(String(r.unitPrice));
      document.getElementById('regCorrQuantity').value = r.requestedQuantity;
      document.getElementById('regCorrQuantity').min = issuedQty || 1;
      document.getElementById('regCorrQuantityWrap').classList.toggle('hidden', fullyIssued);
      document.getElementById('regCorrQuantityLockedBox').classList.toggle('hidden', !fullyIssued);
      document.getElementById('regCorrReason').value = '';
      openLicenseModal('registrationCorrectionModal');
    }
    async function saveRegistrationCorrection() {
      const id = Number(document.getElementById('regCorrId').value);
      const r = licenseDB.purchaseRegistrations.find(x => x.id === id);
      if (!r) return;
      const unitPrice = parseThousandsInput(document.getElementById('regCorrUnitPrice').value);
      const fullyIssued = (r.issuedQuantity || 0) >= r.requestedQuantity;
      const requestedQuantity = fullyIssued ? null : Number(document.getElementById('regCorrQuantity').value);
      const reason = document.getElementById('regCorrReason').value.trim();
      if (!reason) return showToast('Vui lòng nhập lý do đính chính.', 'warning');
      if (!Number.isFinite(unitPrice) || unitPrice < 0) return showToast('Đơn giá không hợp lệ.', 'warning');
      const body = { reason };
      // Chỉ gửi trường nào THỰC SỰ đổi so với giá trị hiện tại — tránh gửi
      // "đính chính" không có gì thay đổi (server bắt buộc có ít nhất 1 trong
      // 2 trường, và việc này giúp log/lịch sử rõ ràng, không lẫn trường
      // không đổi vào mô tả đính chính).
      if (unitPrice !== r.unitPrice) body.unitPrice = unitPrice;
      if (!fullyIssued && requestedQuantity !== r.requestedQuantity) body.requestedQuantity = requestedQuantity;
      if (body.unitPrice === undefined && body.requestedQuantity === undefined) return showToast('Chưa có thay đổi nào so với giá trị hiện tại.', 'warning');
      try {
        await apiFetch(`/api/license/registrations/${id}/request-correction`, { method: 'POST', body: JSON.stringify(body) });
        showToast('Đã gửi đề xuất đính chính, chờ duyệt.', 'success');
        closeLicenseModal('registrationCorrectionModal');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderRegistrationsTable();
        renderAdminRegistrationsTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function approveRegistrationCorrection(id) {
      if (!confirm('Duyệt đính chính này? Giá/số lượng mới sẽ được áp dụng ngay.')) return;
      try {
        await apiFetch(`/api/license/registrations/${id}/approve-correction`, { method: 'POST' });
        showToast('Đã duyệt đính chính.', 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderRegistrationsTable();
        renderAdminRegistrationsTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function rejectRegistrationCorrection(id) {
      if (!confirm('Từ chối đính chính này?')) return;
      try {
        await apiFetch(`/api/license/registrations/${id}/reject-correction`, { method: 'POST' });
        showToast('Đã từ chối đính chính.', 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderRegistrationsTable();
        renderAdminRegistrationsTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    // HTML hiển thị tóm tắt đính chính đang chờ duyệt (dùng chung cho cả 2
    // bảng Đăng ký mua) — hiện ngay dưới badge trạng thái.
    function registrationCorrectionPendingHtml(r) {
      if (!r.correctionRequestedBy) return '';
      const parts = [];
      if (r.correctionUnitPrice !== null && r.correctionUnitPrice !== undefined) parts.push(`Giá → ${formatMoney(r.correctionUnitPrice)}`);
      if (r.correctionRequestedQuantity !== null && r.correctionRequestedQuantity !== undefined) parts.push(`SL → ${r.correctionRequestedQuantity}`);
      return `<br><span class="text-[10px] font-bold text-amber-700 bg-amber-100 px-1.5 py-0.5 rounded-full whitespace-nowrap inline-block mt-0.5">📝 Chờ duyệt đính chính: ${parts.join(', ')}</span>`;
    }

    // --- Đăng ký mua bản quyền (Công ty đăng ký nhu cầu) ---
    function populateRegistrationFilterSelects() {
      document.getElementById('regFilterRound').innerHTML = '<option value="">-- Chọn kỳ mua --</option>' +
        licenseDB.purchaseRounds.map(r => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join('');
    }
    function renderRegistrationsTable() {
      const roundId = document.getElementById('regFilterRound').value;
      const status = document.getElementById('regFilterStatus').value;
      const tbody = document.getElementById('registrationsTableBody');
      if (!roundId) {
        tbody.innerHTML = `<tr><td colspan="11" class="text-center text-gray-500 p-6">👆 Chọn 1 Kỳ mua ở trên để xem/đăng ký.</td></tr>`;
        renderPaginationBar('registrationsPaginationBox', 'registrations', 0, 'renderRegistrationsTable', { itemLabel: 'đăng ký' });
        return;
      }
      let rows = licenseDB.purchaseRegistrations.slice();
      if (roundId) rows = rows.filter(r => r.roundId === Number(roundId));
      if (status) rows = rows.filter(r => r.status === status);
      if (rows.length === 0) {
        tbody.innerHTML = `<tr><td colspan="11" class="text-center text-gray-500 p-4">Chưa có đăng ký nào.</td></tr>`;
        renderPaginationBar('registrationsPaginationBox', 'registrations', 0, 'renderRegistrationsTable', { itemLabel: 'đăng ký' });
        return;
      }
      const pageOffset = (getPaginationState('registrations').page - 1) * getPaginationState('registrations').pageSize;
      const pageRows = paginateSlice('registrations', rows);
      tbody.innerHTML = pageRows.map((r, i) => {
        const round = licenseDB.purchaseRounds.find(x => x.id === r.roundId);
        const company = licenseDB.companies.find(x => x.id === r.companyId);
        const item = licenseDB.purchaseRoundItems.find(x => x.id === r.roundItemId);
        const software = item ? licenseDB.softwareCatalog.find(s => s.id === item.softwareId) : null;
        return `
          <tr class="hover:bg-gray-50">
            <td class="border p-2">${pageOffset + i + 1}</td>
            <td class="border p-2">${escapeHtml(round ? round.name : '—')}</td>
            <td class="border p-2">${escapeHtml(company ? company.name : '—')}</td>
            <td class="border p-2">${escapeHtml(software ? software.name : '—')}</td>
            <td class="border p-2 text-center">${r.currentQuantity}</td>
            <td class="border p-2 text-center font-semibold">${r.requestedQuantity}</td>
            <td class="border p-2 text-right">${formatMoney(r.unitPrice)}</td>
            <td class="border p-2 text-right font-semibold">${formatMoney(r.totalAmount)}</td>
            <!-- Ở bước đăng ký mua, hạn dùng thật (r.expiryDate) chưa xác định
                 (chỉ chốt khi Phát hành) — tạm hiển thị Loại license khai báo
                 ở tab Phần mềm thay vì mặc định "Vĩnh viễn". -->
            <td class="border p-2">${r.expiryDate ? expiryLabel(r.expiryDate) : (software ? licenseTypeBadge(software.licenseType) : '—')}</td>
            <td class="border p-2 text-center">${purchaseStatusBadge(r.status)}${r.status === 'APPROVED' && r.issuedQuantity > 0 ? `<br><span class="text-[10px] font-bold text-teal-700">Đã phát hành ${r.issuedQuantity}/${r.requestedQuantity}</span>` : ''}${r.status === 'PENDING' && r.editRequested ? '<br><span class="text-[10px] font-bold text-blue-600">Đã yêu cầu bổ sung</span>' : ''}${registrationCorrectionPendingHtml(r)}</td>
            <td class="border p-2 text-center whitespace-nowrap">
              ${r.status === 'PENDING' && r.editRequested ? `<button ${dc('openRegistrationEditModal', r.id)} class="px-1.5 py-0.5 rounded hover:bg-brand-100 text-brand-700 text-[11px] font-semibold whitespace-nowrap">✏️ Sửa</button>` : ''}
              ${r.status !== 'REJECTED' ? `<button ${dc('openRegistrationCorrectionModal', r.id)} class="px-1.5 py-0.5 rounded hover:bg-amber-100 text-amber-700 text-[11px] font-semibold whitespace-nowrap">📝 Đính chính</button>` : ''}
              ${r.status === 'REJECTED' && !r.editRequested ? '—' : ''}
            </td>
          </tr>
        `;
      }).join('');
      renderPaginationBar('registrationsPaginationBox', 'registrations', rows.length, 'renderRegistrationsTable', { itemLabel: 'đăng ký' });
    }
    // --- Bảng nhiều dòng phần mềm khi Đăng ký mua bản quyền ---
    // Tự động liệt kê sẵn phần mềm công ty đang dùng mà sắp/đã hết hạn (nằm
    // trong phạm vi phần mềm có ở kỳ mua này) — dựa trên licenseDB.licenseCodes
    // đã có sẵn từ bootstrap, không cần gọi thêm API.
    const REG_RENEWAL_WINDOW_DAYS = 30;
    let regRows = [];
    let regRowSeq = 1;
    function nearestExpiryFor(companyId, softwareId) {
      // Bỏ qua mã Vĩnh viễn (expiryDate null) — không bao giờ tính là sắp hết hạn.
      const codes = licenseDB.licenseCodes.filter(c => c.companyId === companyId && c.softwareId === softwareId && c.expiryDate);
      return codes.reduce((min, c) => (!min || c.expiryDate < min) ? c.expiryDate : min, null);
    }
    function isRenewalCandidate(companyId, softwareId) {
      const expiry = nearestExpiryFor(companyId, softwareId);
      if (!expiry) return false;
      const diffDays = Math.floor((new Date(expiry) - new Date(new Date().toDateString())) / 86400000);
      return diffDays <= REG_RENEWAL_WINDOW_DAYS;
    }
    function regExpiryBadge(companyId, softwareId) {
      if (currentCodeCount(companyId, softwareId) === 0) return '<span class="text-gray-400">— chưa từng mua</span>';
      const expiry = nearestExpiryFor(companyId, softwareId);
      if (!expiry) return '<span class="text-[10px] font-bold text-green-700 bg-green-100 px-1.5 py-0.5 rounded-full">Vĩnh viễn</span>';
      const diffDays = Math.floor((new Date(expiry) - new Date(new Date().toDateString())) / 86400000);
      let tag;
      if (diffDays < 0) tag = `<span class="text-[10px] font-bold text-red-700 bg-red-100 px-1.5 py-0.5 rounded-full">Đã hết hạn</span>`;
      else if (diffDays <= REG_RENEWAL_WINDOW_DAYS) tag = `<span class="text-[10px] font-bold text-amber-700 bg-amber-100 px-1.5 py-0.5 rounded-full">Còn ${diffDays} ngày</span>`;
      else tag = `<span class="text-[10px] font-bold text-green-700 bg-green-100 px-1.5 py-0.5 rounded-full">Còn hạn</span>`;
      return `<div class="flex flex-col gap-0.5">${tag}<span class="text-[10px] text-gray-400">${expiry}</span></div>`;
    }
    function isRegRoundNewType() {
      const roundId = Number(document.getElementById('regRound').value) || null;
      const round = roundId ? licenseDB.purchaseRounds.find(r => r.id === roundId) : null;
      return !!round && round.roundType === 'NEW';
    }
    function autoPopulateRegRows() {
      const companyId = Number(document.getElementById('regCompany').value) || null;
      const roundId = Number(document.getElementById('regRound').value) || null;
      regRows = [];
      // Kỳ mua mới (NEW) không có khái niệm "sắp hết hạn" để gợi ý — chỉ Kỳ
      // gia hạn (RENEWAL) mới tự gợi ý theo phần mềm sắp hết hạn.
      if (companyId && roundId && !isRegRoundNewType()) {
        licenseDB.purchaseRoundItems.filter(i => i.roundId === roundId).forEach(it => {
          if (isRenewalCandidate(companyId, it.softwareId)) {
            regRows.push({ id: regRowSeq++, roundItemId: it.id, quantity: currentCodeCount(companyId, it.softwareId), auto: true });
          }
        });
      }
      renderRegRows();
    }
    function onRegRoundOrCompanyChange() {
      autoPopulateRegRows();
    }
    function renderRegRows() {
      const tbody = document.getElementById('regItemsBody');
      const companyId = Number(document.getElementById('regCompany').value) || null;
      const roundId = Number(document.getElementById('regRound').value) || null;
      const roundItems = roundId ? licenseDB.purchaseRoundItems.filter(i => i.roundId === roundId) : [];
      const isNew = isRegRoundNewType();
      document.getElementById('regExpiryCurrentHeader').classList.toggle('hidden', isNew);
      document.getElementById('regExpiryNewHeader').classList.toggle('hidden', isNew);
      document.getElementById('regQuantityHeader').textContent = isNew ? 'SL mua thêm' : 'SL đăng ký mới';
      if (regRows.length === 0) {
        tbody.innerHTML = `<tr><td colspan="${isNew ? 5 : 7}" class="text-center text-gray-400 p-3">${isNew ? 'Chưa có phần mềm nào — bấm "+ Thêm dòng" để đăng ký mua thêm.' : 'Không có phần mềm nào sắp hết hạn cho công ty này — bấm "+ Thêm dòng" để đăng ký mua mới.'}</td></tr>`;
      } else {
        tbody.innerHTML = regRows.map(row => {
          const usedElsewhere = new Set(regRows.filter(r => r.id !== row.id).map(r => r.roundItemId));
          const options = roundItems.filter(it => it.id === row.roundItemId || !usedElsewhere.has(it.id));
          const item = roundItems.find(it => it.id === row.roundItemId);
          const used = (companyId && item) ? currentCodeCount(companyId, item.softwareId) : 0;
          const total = item ? item.unitPrice * (row.quantity || 0) : 0;
          return `
            <tr>
              <td class="border p-1.5">
                <select ${dchg('updateRegRow', row.id, 'roundItemId', LIVE_VALUE_NUM)} class="w-full border p-1 rounded text-xs bg-white">
                  ${options.map(it => {
                    const s = licenseDB.softwareCatalog.find(x => x.id === it.softwareId);
                    return `<option value="${it.id}" ${it.id === row.roundItemId ? 'selected' : ''}>${escapeHtml(s ? s.name : '—')}</option>`;
                  }).join('')}
                </select>
                ${row.auto ? '<span class="inline-block text-[9px] font-bold text-teal-700 bg-teal-50 border border-teal-600 rounded-full px-1.5 mt-1">Gợi ý gia hạn</span>' : ''}
              </td>
              ${isNew ? '' : `<td class="border p-1.5">${(item && companyId) ? regExpiryBadge(companyId, item.softwareId) : '<span class="text-gray-400">—</span>'}</td>`}
              <td class="border p-1.5 text-center text-gray-500">${used}</td>
              <td class="border p-1.5"><input type="number" min="1" value="${row.quantity}" ${din('updateRegRow', row.id, 'quantity', LIVE_VALUE_NUM)} class="w-full border p-1 rounded text-xs"></td>
              ${isNew ? '' : `<td class="border p-1.5 text-gray-500">${item ? expiryLabel(item.expiryDate) : '—'}</td>`}
              <td class="border p-1.5 text-right font-semibold">${formatMoney(total)}</td>
              <td class="border p-1.5 text-center"><button type="button" ${dc('removeRegRow', row.id)} class="text-red-500 hover:text-red-700">🗑️</button></td>
            </tr>
          `;
        }).join('');
      }
      const grandTotal = regRows.reduce((sum, row) => {
        const item = roundItems.find(it => it.id === row.roundItemId);
        return sum + (item ? item.unitPrice * (row.quantity || 0) : 0);
      }, 0);
      document.getElementById('regTotal').textContent = formatMoney(grandTotal);
    }
    function updateRegRow(id, field, value) {
      const row = regRows.find(r => r.id === id);
      if (!row) return;
      if (field === 'roundItemId') row.auto = false;
      row[field] = value;
      renderRegRows();
    }
    function removeRegRow(id) {
      regRows = regRows.filter(r => r.id !== id);
      renderRegRows();
    }
    function addRegRow() {
      const roundId = Number(document.getElementById('regRound').value) || null;
      const roundItems = roundId ? licenseDB.purchaseRoundItems.filter(i => i.roundId === roundId) : [];
      const usedIds = new Set(regRows.map(r => r.roundItemId));
      const next = roundItems.find(it => !usedIds.has(it.id));
      if (!next) { showToast(roundItems.length === 0 ? 'Kỳ mua này chưa có phần mềm nào.' : 'Đã thêm hết phần mềm có trong kỳ mua này.', 'warning'); return; }
      regRows.push({ id: regRowSeq++, roundItemId: next.id, quantity: 1, auto: false });
      renderRegRows();
    }
    function openRegistrationModal() {
      const openRounds = licenseDB.purchaseRounds.filter(r => r.status === 'OPEN');
      document.getElementById('regRound').innerHTML = openRounds.length
        ? openRounds.map(r => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join('')
        : '<option value="">-- Không có kỳ mua nào đang mở --</option>';
      document.getElementById('regCompany').innerHTML = licenseDB.companies.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
      document.getElementById('regNote').value = '';
      autoPopulateRegRows();
      openLicenseModal('registrationModal');
    }
    async function saveRegistration() {
      const roundId = Number(document.getElementById('regRound').value);
      const companyId = Number(document.getElementById('regCompany').value);
      const note = document.getElementById('regNote').value.trim();
      if (!roundId) return showToast('Vui lòng chọn Kỳ mua.', 'warning');
      if (!companyId) return showToast('Vui lòng chọn Công ty.', 'warning');
      if (regRows.length === 0) return showToast('Vui lòng thêm ít nhất 1 phần mềm để đăng ký.', 'warning');
      const invalidRow = regRows.find(r => !r.quantity || r.quantity < 1);
      if (invalidRow) return showToast('Vui lòng nhập Số lượng hợp lệ cho mọi dòng.', 'warning');
      const items = regRows.map(r => ({ roundItemId: r.roundItemId, requestedQuantity: r.quantity }));
      try {
        await apiFetch('/api/license/registrations', { method: 'POST', body: JSON.stringify({ roundId, companyId, items, note }) });
        showToast(`Đã gửi ${items.length} đăng ký, chờ duyệt.`, 'success');
        closeLicenseModal('registrationModal');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderRegistrationsTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    // --- Ngân sách (module ĐỘC LẬP với Kỳ mua — dự trù theo đơn vị trực thuộc) ---
    function budgetStatusBadge(status) { return purchaseStatusBadge(status); }
    function budgetItemLabel(item) {
      if (item.itemType === 'SOFTWARE' || !item.itemType) {
        const sw = licenseDB.softwareCatalog.find(s => s.id === item.softwareId) || (typeof licensePortalDB !== 'undefined' && licensePortalDB.softwareCatalog.find(s => s.id === item.softwareId));
        return sw ? sw.name : '—';
      }
      // Hạng mục mới (từ khi có Danh mục HC/DV/Khác) tra theo catalogItemId;
      // hạng mục cũ nhập tên tự do trước tính năng này vẫn còn item_name, giữ
      // lại để không mất dữ liệu hiển thị.
      if (item.catalogItemId) {
        const cat = licenseDB.budgetItemCatalog.find(c => c.id === item.catalogItemId) || (typeof licensePortalDB !== 'undefined' && licensePortalDB.budgetItemCatalog.find(c => c.id === item.catalogItemId));
        if (cat) return cat.name;
      }
      return item.itemName || '—';
    }
    function budgetItemTypeBadge(item) {
      const label = BUDGET_ITEM_TYPE_LABELS[item.itemType || 'SOFTWARE'] || 'Phần mềm';
      const colors = { SOFTWARE: 'text-brand-700 bg-brand-50', HARDWARE: 'text-orange-700 bg-orange-50', SERVICE: 'text-purple-700 bg-purple-50', OTHER: 'text-slate-700 bg-slate-100' };
      return `<span class="text-[10px] font-bold px-1.5 py-0.5 rounded ${colors[item.itemType] || colors.SOFTWARE}">${label}</span>`;
    }
    function capexOpexBadge(capexOpex) {
      if (!capexOpex) return '<span class="text-[10px] text-gray-400">—</span>';
      const colors = { CAPEX: 'text-sky-700 bg-sky-50', OPEX: 'text-rose-700 bg-rose-50' };
      return `<span class="text-[10px] font-bold px-1.5 py-0.5 rounded ${colors[capexOpex] || 'text-gray-600 bg-gray-100'}">${capexOpex}</span>`;
    }

    // --- Danh mục hạng mục Phần cứng/Dịch vụ/Khác (chọn khi thêm hạng mục
    // vào Kỳ ngân sách, thay cho gõ tay tự do) ---
    function renderBudgetItemCatalogTable() {
      const tbody = document.getElementById('budgetItemCatalogTableBody');
      const filterType = document.getElementById('itemCatalogFilterType').value;
      const rows = licenseDB.budgetItemCatalog.filter(c => !filterType || c.itemType === filterType);
      if (rows.length === 0) {
        tbody.innerHTML = `<tr><td colspan="6" class="text-center text-gray-400 p-4">Chưa có hạng mục nào trong danh mục — bấm "+ Thêm hạng mục" để bắt đầu.</td></tr>`;
        return;
      }
      tbody.innerHTML = rows.map(c => `
        <tr class="${c.active ? '' : 'opacity-50'}">
          <td class="border p-2">${escapeHtml(c.name)}</td>
          <td class="border p-2">${BUDGET_ITEM_TYPE_LABELS[c.itemType] || c.itemType}</td>
          <td class="border p-2">${escapeHtml(c.unit || '—')}</td>
          <td class="border p-2">${c.systemCategoryCode ? escapeHtml((budget2AdminCategories.find(x => x.code === c.systemCategoryCode) || {}).name || c.systemCategoryCode) : '—'}</td>
          <td class="border p-2 text-center">${c.active ? '✅' : '—'}</td>
          <td class="border p-2 text-center whitespace-nowrap">
            <button ${dc('openBudgetItemCatalogModal', c.id)} class="px-1.5 py-0.5 rounded hover:bg-brand-100 text-brand-700">✏️ Sửa</button>
            <button ${dc('deleteBudgetItemCatalog', c.id, `${escapeJsAttr(c.name)}`)} class="px-1.5 py-0.5 rounded hover:bg-red-100 text-red-600">🗑️ Xóa</button>
          </td>
        </tr>
      `).join('');
    }
    function openBudgetItemCatalogModal(id) {
      const item = id ? licenseDB.budgetItemCatalog.find(c => c.id === id) : null;
      document.getElementById('budgetItemCatalogModalTitle').textContent = item ? 'Sửa hạng mục trong danh mục' : 'Thêm hạng mục vào danh mục';
      document.getElementById('budgetItemCatalogId').value = item ? item.id : '';
      const typeSelect = document.getElementById('budgetItemCatalogType');
      typeSelect.value = item ? item.itemType : (document.getElementById('itemCatalogFilterType').value || 'HARDWARE');
      typeSelect.disabled = !!item; // không cho đổi Loại sau khi tạo — tránh lệch dữ liệu với các kỳ ngân sách đã dùng hạng mục này
      document.getElementById('budgetItemCatalogName').value = item ? item.name : '';
      document.getElementById('budgetItemCatalogUnit').value = item ? (item.unit || '') : '';
      const sysCatSelect = document.getElementById('budgetItemCatalogSystemCategory');
      sysCatSelect.innerHTML = '<option value="">-- Không gắn --</option>'
        + budget2AdminCategories.map(c => `<option value="${escapeHtml(c.code)}">${escapeHtml(c.name)}${c.active ? '' : ' (đã ẩn)'}</option>`).join('');
      sysCatSelect.value = item && item.systemCategoryCode ? item.systemCategoryCode : '';
      document.getElementById('budgetItemCatalogActiveWrap').classList.toggle('hidden', !item);
      document.getElementById('budgetItemCatalogActive').checked = item ? item.active : true;
      openLicenseModal('budgetItemCatalogModal');
    }
    async function saveBudgetItemCatalog() {
      const id = document.getElementById('budgetItemCatalogId').value;
      const itemType = document.getElementById('budgetItemCatalogType').value;
      const name = document.getElementById('budgetItemCatalogName').value.trim();
      const unit = document.getElementById('budgetItemCatalogUnit').value.trim();
      const systemCategoryCode = document.getElementById('budgetItemCatalogSystemCategory').value || null;
      const active = document.getElementById('budgetItemCatalogActive').checked;
      if (!name) return showToast('Vui lòng nhập Tên hạng mục.', 'warning');
      try {
        let newId = null;
        if (id) {
          await apiFetch(`/api/license/budget-item-catalog/${id}`, { method: 'PUT', body: JSON.stringify({ name, unit, active, systemCategoryCode }) });
          showToast('Đã cập nhật hạng mục trong danh mục.', 'success');
        } else {
          const created = await apiFetch('/api/license/budget-item-catalog', { method: 'POST', body: JSON.stringify({ itemType, name, unit, systemCategoryCode }) });
          newId = created && created.id;
          showToast('Đã thêm hạng mục vào danh mục.', 'success');
        }
        closeLicenseModal('budgetItemCatalogModal');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderBudgetItemCatalogTable();
        // Nếu đang mở dở modal Thêm hạng mục vào Kỳ ngân sách (bấm "+ Thêm mới
        // vào danh mục" ngay trong đó) thì làm mới dropdown và chọn luôn hạng
        // mục vừa tạo, khỏi phải đóng mở lại modal thêm lần nữa.
        const roundItemModal = document.getElementById('budgetRoundItemModal');
        if (roundItemModal && !roundItemModal.classList.contains('hidden')) {
          populateBudgetRoundItemCatalogSelect(document.getElementById('budgetRoundItemType').value, newId);
        }
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function deleteBudgetItemCatalog(id, name) {
      const ok = await showConfirm({ title: 'Xóa hạng mục', message: `Xóa hẳn "${name}" khỏi danh mục? Chỉ xóa được nếu chưa có Kỳ ngân sách nào dùng hạng mục này — nếu đã dùng, hãy sửa và bỏ chọn "Đang dùng" thay vì xóa.`, danger: true, confirmText: 'Xóa' });
      if (!ok) return;
      try {
        await apiFetch(`/api/license/budget-item-catalog/${id}`, { method: 'DELETE' });
        showToast(`Đã xóa "${name}" khỏi danh mục.`, 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderBudgetItemCatalogTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    function renderBudgetRoundsList() {
      const container = document.getElementById('budgetRoundsListContainer');
      const jumpSelect = document.getElementById('budgetRoundJumpSelect');
      if (jumpSelect) {
        jumpSelect.innerHTML = '<option value="">-- Nhảy tới kỳ --</option>' +
          licenseDB.budgetRounds.map(r => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join('');
      }
      if (licenseDB.budgetRounds.length === 0) {
        container.innerHTML = `<div class="text-center text-gray-500 text-sm p-6 border rounded bg-gray-50">Chưa có kỳ ngân sách nào — bấm "+ Tạo kỳ ngân sách mới" để bắt đầu.</div>`;
        return;
      }
      container.innerHTML = licenseDB.budgetRounds.map(r => {
        const items = licenseDB.budgetRoundItems.filter(i => i.roundId === r.id);
        const isOpen = r.status === 'OPEN';
        const scopeLabel = roundScopeLabel(r);
        const isExpanded = expandedBudgetRounds.has(r.id);
        return `
          <div id="budgetRoundCard_${r.id}" class="bg-white border rounded-lg shadow-sm overflow-hidden">
            <div class="flex justify-between items-center gap-2 px-4 py-3 bg-amber-50 border-b">
              <div class="flex items-center gap-2 flex-wrap cursor-pointer" ${dc('toggleRoundExpand', 'budget', r.id)}>
                <span class="text-amber-700 font-bold w-3 inline-block">${isExpanded ? '▾' : '▸'}</span>
                <h3 class="font-bold text-amber-900 text-sm">${escapeHtml(r.name)}</h3>
                <span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${isOpen ? 'text-green-700 bg-green-100' : 'text-gray-600 bg-gray-200'}">${isOpen ? 'Đang mở' : 'Đã đóng'}</span>
                <span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${scopeLabel ? 'text-indigo-700 bg-indigo-100' : 'text-gray-500 bg-gray-100'}">Phạm vi: ${scopeLabel || 'Không giới hạn'}</span>
                <span class="text-[10px] text-gray-500">${items.length} hạng mục</span>
                ${roundCompletionBadge(r, items, licenseDB.budgetRegistrations, 'budget')}
              </div>
              <div class="flex gap-1 text-xs">
                ${isOpen ? `<button ${dc('openBudgetRoundItemModal', r.id)} class="px-2 py-1 rounded hover:bg-brand-100 font-semibold text-brand-700">+ Thêm hạng mục</button>` : ''}
                <button ${dc('toggleBudgetRoundStatus', r.id, `${isOpen ? 'CLOSED' : 'OPEN'}`)} class="px-2 py-1 rounded hover:bg-gray-100 text-gray-700">${isOpen ? '🔒 Đóng kỳ' : '🔓 Mở lại'}</button>
                <button ${dc('deleteBudgetRound', r.id, `${escapeJsAttr(r.name)}`)} class="px-2 py-1 rounded hover:bg-danger-100 text-danger-700" title="Xóa cả kỳ ngân sách này (chỉ xóa được khi chưa có dự trù)">🗑️ Xóa kỳ</button>
              </div>
            </div>
            ${isExpanded ? `
            <div class="p-3">
              ${r.note ? `<p class="text-xs text-gray-500 mb-2">${escapeHtml(r.note)}</p>` : ''}
              ${items.length === 0 ? `<div class="text-xs text-gray-400">Chưa có hạng mục nào trong kỳ này.</div>` : `
                <table class="w-full text-xs border-collapse">
                  <thead><tr class="bg-gray-50 text-left"><th class="border p-1.5">Hạng mục</th><th class="border p-1.5">Loại</th><th class="border p-1.5">CAPEX/OPEX</th><th class="border p-1.5 text-right">Đơn giá dự kiến</th><th class="border p-1.5 text-center whitespace-nowrap">Thao tác</th></tr></thead>
                  <tbody>
                    ${items.map(i => {
                      return `<tr>
                        <td class="border p-1.5">${escapeHtml(budgetItemLabel(i))}${i.description ? `<div class="text-[10px] text-gray-400 mt-0.5">${escapeHtml(i.description)}</div>` : ''}</td>
                        <td class="border p-1.5">${budgetItemTypeBadge(i)}</td>
                        <td class="border p-1.5">${capexOpexBadge(i.capexOpex)}</td>
                        <td class="border p-1.5 text-right">${formatMoney(i.unitPrice)}</td>
                        <td class="border p-1.5 text-center whitespace-nowrap">
                          <button ${dc('openBudgetRoundItemModal', r.id, i.id)} class="px-1.5 py-0.5 rounded hover:bg-brand-100 text-brand-700">✏️</button>
                          <button ${dc('openBudgetActualsModal', i.id)} class="px-1.5 py-0.5 rounded hover:bg-teal-100 text-teal-700" title="Nhập mua thực tế">💰</button>
                          <button ${dc('deleteBudgetRoundItem', r.id, i.id)} class="px-1.5 py-0.5 rounded hover:bg-red-100 text-red-600">🗑️</button>
                        </td>
                      </tr>`;
                    }).join('')}
                  </tbody>
                </table>
              `}
            </div>` : ''}
          </div>
        `;
      }).join('');
    }
    let budgetRoundCreateRows = [];
    let budgetRoundCreateRowSeq = 1;
    const BUDGET_ITEM_TYPE_LABELS = { SOFTWARE: 'Phần mềm', HARDWARE: 'Phần cứng', SERVICE: 'Dịch vụ', OTHER: 'Khác' };
    function renderBudgetRoundCreateRows() {
      const tbody = document.getElementById('budgetRoundCreateItemsBody');
      const hint = document.getElementById('budgetRoundCreateItemsHint');
      if (budgetRoundCreateRows.length === 0) {
        tbody.innerHTML = `<tr><td colspan="6" class="text-center text-gray-400 p-3">Chưa có hạng mục nào — bấm "+ Thêm dòng" để bắt đầu.</td></tr>`;
        hint.textContent = '';
        return;
      }
      hint.textContent = `${budgetRoundCreateRows.length} hạng mục`;
      tbody.innerHTML = budgetRoundCreateRows.map(row => {
        const usedElsewhere = new Set(budgetRoundCreateRows.filter(r => r.id !== row.id && r.itemType === 'SOFTWARE').map(r => r.softwareId));
        const options = licenseDB.softwareCatalog.filter(s => s.id === row.softwareId || !usedElsewhere.has(s.id));
        const usedCatalogElsewhere = new Set(budgetRoundCreateRows.filter(r => r.id !== row.id && r.itemType === row.itemType && r.itemType !== 'SOFTWARE').map(r => r.catalogItemId));
        const catalogOptions = licenseDB.budgetItemCatalog.filter(c => c.itemType === row.itemType && (c.id === row.catalogItemId || c.active) && !usedCatalogElsewhere.has(c.id));
        return `
          <tr>
            <td class="border p-1.5">
              <select ${dchg('updateBudgetRoundCreateRow', row.id, 'itemType', LIVE_VALUE)} class="w-full border p-1 rounded text-xs bg-white">
                ${Object.entries(BUDGET_ITEM_TYPE_LABELS).map(([v, l]) => `<option value="${v}" ${v === row.itemType ? 'selected' : ''}>${l}</option>`).join('')}
              </select>
            </td>
            <td class="border p-1.5">
              ${row.itemType === 'SOFTWARE'
                ? `<select ${dchg('updateBudgetRoundCreateRow', row.id, 'softwareId', LIVE_VALUE_NUM)} class="w-full border p-1 rounded text-xs bg-white">
                    ${options.map(s => `<option value="${s.id}" ${s.id === row.softwareId ? 'selected' : ''}>${escapeHtml(s.name)}</option>`).join('')}
                  </select>`
                : catalogOptions.length
                  ? `<select ${dchg('updateBudgetRoundCreateRow', row.id, 'catalogItemId', LIVE_VALUE_NUM)} class="w-full border p-1 rounded text-xs bg-white">
                      ${catalogOptions.map(c => `<option value="${c.id}" ${c.id === row.catalogItemId ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('')}
                    </select>`
                  : `<span class="text-[11px] text-amber-600">Chưa có trong danh mục — vào tab "Danh mục HC/DV/Khác" để thêm trước.</span>`}
            </td>
            <td class="border p-1.5">
              <input type="number" min="0" step="1000" value="${row.unitPrice}" ${din('updateBudgetRoundCreateRow', row.id, 'unitPrice', LIVE_VALUE_NUM)} class="w-full border p-1 rounded text-xs">
            </td>
            <td class="border p-1.5">
              <select ${dchg('updateBudgetRoundCreateRow', row.id, 'capexOpex', LIVE_VALUE)} class="w-full border p-1 rounded text-xs bg-white ${!row.capexOpex ? 'border-amber-400' : ''}">
                <option value="" ${!row.capexOpex ? 'selected' : ''}>-- Chọn --</option>
                <option value="CAPEX" ${row.capexOpex === 'CAPEX' ? 'selected' : ''}>CAPEX</option>
                <option value="OPEX" ${row.capexOpex === 'OPEX' ? 'selected' : ''}>OPEX</option>
              </select>
            </td>
            <td class="border p-1.5">
              <input type="text" value="${escapeHtml(row.description || '')}" maxlength="500" ${din('updateBudgetRoundCreateRow', row.id, 'description', LIVE_VALUE)} placeholder="Tùy chọn" class="w-full border p-1 rounded text-xs">
            </td>
            <td class="border p-1.5 text-center">
              <button type="button" ${dc('removeBudgetRoundCreateRow', row.id)} class="text-red-500 hover:text-red-700">🗑️</button>
            </td>
          </tr>
        `;
      }).join('');
    }
    function updateBudgetRoundCreateRow(id, field, value) {
      const row = budgetRoundCreateRows.find(r => r.id === id);
      if (!row) return;
      row[field] = value;
      if (field === 'itemType') renderBudgetRoundCreateRows();
    }
    function removeBudgetRoundCreateRow(id) {
      budgetRoundCreateRows = budgetRoundCreateRows.filter(r => r.id !== id);
      renderBudgetRoundCreateRows();
    }
    function addBudgetRoundCreateRow() {
      const usedIds = new Set(budgetRoundCreateRows.filter(r => r.itemType === 'SOFTWARE').map(r => r.softwareId));
      const next = licenseDB.softwareCatalog.find(s => !usedIds.has(s.id));
      budgetRoundCreateRows.push({ id: budgetRoundCreateRowSeq++, itemType: 'SOFTWARE', softwareId: next ? next.id : null, catalogItemId: null, unitPrice: 0, capexOpex: '', description: '' });
      renderBudgetRoundCreateRows();
    }
    function openBudgetRoundModal() {
      document.getElementById('budgetRoundName').value = '';
      document.getElementById('budgetRoundNote').value = '';
      budgetRoundCreateRows = [];
      renderBudgetRoundCreateRows();
      populateScopePicker('budgetRound');
      openLicenseModal('budgetRoundModal');
    }
    async function saveBudgetRound() {
      const name = document.getElementById('budgetRoundName').value.trim();
      const note = document.getElementById('budgetRoundNote').value.trim();
      if (!name) return showToast('Vui lòng nhập Tên kỳ ngân sách.', 'warning');
      if (budgetRoundCreateRows.some(r => r.unitPrice < 0)) return showToast('Đơn giá không hợp lệ.', 'warning');
      if (budgetRoundCreateRows.some(r => !r.capexOpex)) return showToast('Vui lòng chọn CAPEX/OPEX cho mọi hạng mục.', 'warning');
      if (budgetRoundCreateRows.some(r => r.itemType === 'SOFTWARE' ? !r.softwareId : !r.catalogItemId)) return showToast('Vui lòng chọn Phần mềm hoặc chọn hạng mục trong danh mục cho mọi dòng.', 'warning');
      const items = budgetRoundCreateRows.map(r => ({ itemType: r.itemType, softwareId: r.softwareId, catalogItemId: r.catalogItemId, capexOpex: r.capexOpex, unitPrice: r.unitPrice, description: r.description }));
      const { scopeType, scopeId } = getScopePayload('budgetRound');
      if (scopeType && !scopeId) return showToast('Vui lòng chọn công ty/đơn vị cho phạm vi.', 'warning');
      try {
        const created = await apiFetch('/api/license/budget-rounds', { method: 'POST', body: JSON.stringify({ name, note, items, scopeType, scopeId }) });
        showToast(`Đã tạo kỳ ngân sách "${name}"${items.length ? ` với ${items.length} hạng mục` : ''}.`, 'success');
        closeLicenseModal('budgetRoundModal');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        if (created && created.id) expandedBudgetRounds.add(created.id);
        renderBudgetRoundsList();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function toggleBudgetRoundStatus(id, status) {
      try {
        await apiFetch(`/api/license/budget-rounds/${id}`, { method: 'PUT', body: JSON.stringify({ status }) });
        showToast(status === 'CLOSED' ? 'Đã đóng kỳ ngân sách.' : 'Đã mở lại kỳ ngân sách.', 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderBudgetRoundsList();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function deleteBudgetRound(id, name) {
      const ok = await showConfirm({ title: 'Xóa kỳ ngân sách', message: `Xóa hẳn kỳ ngân sách "${name}" (dùng khi tạo nhầm)? Chỉ xóa được nếu kỳ này chưa có đơn vị nào dự trù.`, danger: true, confirmText: 'Xóa' });
      if (!ok) return;
      try {
        await apiFetch(`/api/license/budget-rounds/${id}`, { method: 'DELETE' });
        showToast(`Đã xóa kỳ ngân sách "${name}".`, 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderBudgetRoundsList();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    function populateBudgetRoundItemCatalogSelect(itemType, selectedId) {
      const select = document.getElementById('budgetRoundItemCatalog');
      const options = licenseDB.budgetItemCatalog.filter(c => c.itemType === itemType && (c.active || c.id === selectedId));
      select.innerHTML = options.length
        ? options.map(c => `<option value="${c.id}" ${c.id === selectedId ? 'selected' : ''}>${escapeHtml(c.name)}${c.unit ? ` (${escapeHtml(c.unit)})` : ''}</option>`).join('')
        : '<option value="">-- Chưa có hạng mục, bấm "+ Thêm mới vào danh mục" --</option>';
    }
    function onBudgetRoundItemTypeChange() {
      const itemType = document.getElementById('budgetRoundItemType').value;
      const isSoftware = itemType === 'SOFTWARE';
      document.getElementById('budgetRoundItemSoftwareWrap').classList.toggle('hidden', !isSoftware);
      document.getElementById('budgetRoundItemNameWrap').classList.toggle('hidden', isSoftware);
      if (!isSoftware) populateBudgetRoundItemCatalogSelect(itemType);
    }
    function openBudgetRoundItemModal(roundId, itemId) {
      document.getElementById('budgetRoundItemRoundId').value = roundId;
      document.getElementById('budgetRoundItemItemId').value = itemId || '';
      const editing = itemId ? licenseDB.budgetRoundItems.find(i => i.id === itemId) : null;
      document.getElementById('budgetRoundItemType').value = editing ? editing.itemType : 'SOFTWARE';
      const usedSoftwareIds = new Set(licenseDB.budgetRoundItems.filter(i => i.roundId === roundId && i.itemType === 'SOFTWARE' && i.id !== itemId).map(i => i.softwareId));
      const options = licenseDB.softwareCatalog.filter(s => !usedSoftwareIds.has(s.id));
      document.getElementById('budgetRoundItemSoftware').innerHTML = options.length
        ? options.map(s => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join('')
        : '<option value="">-- Không còn phần mềm nào để thêm --</option>';
      onBudgetRoundItemTypeChange();
      // Sửa: không cho đổi loại hạng mục/phần mềm/hạng mục danh mục (coi như
      // xóa+tạo mới, đã có sẵn đường đó — xem chú thích PUT
      // /api/license/budget-rounds/:roundId/items/:itemId).
      document.getElementById('budgetRoundItemType').disabled = !!editing;
      document.getElementById('budgetRoundItemSoftware').disabled = !!editing;
      document.getElementById('budgetRoundItemCatalog').disabled = !!editing;
      if (editing) {
        if (editing.itemType === 'SOFTWARE') document.getElementById('budgetRoundItemSoftware').value = editing.softwareId;
        else if (editing.catalogItemId) document.getElementById('budgetRoundItemCatalog').value = editing.catalogItemId;
      }
      document.getElementById('budgetRoundItemUnitPrice').value = editing ? String(editing.unitPrice) : '';
      document.getElementById('budgetRoundItemCapexOpex').value = editing ? editing.capexOpex : '';
      document.getElementById('budgetRoundItemDescription').value = editing ? (editing.description || '') : '';
      document.getElementById('budgetRoundItemModalTitle').textContent = editing ? 'Sửa hạng mục kỳ ngân sách' : 'Thêm hạng mục vào kỳ ngân sách';
      document.getElementById('budgetRoundItemSaveBtn').textContent = editing ? 'Lưu' : 'Thêm';
      openLicenseModal('budgetRoundItemModal');
    }
    async function saveBudgetRoundItem() {
      const roundId = Number(document.getElementById('budgetRoundItemRoundId').value);
      const itemId = Number(document.getElementById('budgetRoundItemItemId').value) || null;
      const itemType = document.getElementById('budgetRoundItemType').value;
      const softwareId = Number(document.getElementById('budgetRoundItemSoftware').value);
      const catalogItemId = Number(document.getElementById('budgetRoundItemCatalog').value);
      const unitPrice = parseThousandsInput(document.getElementById('budgetRoundItemUnitPrice').value);
      const capexOpex = document.getElementById('budgetRoundItemCapexOpex').value;
      const description = document.getElementById('budgetRoundItemDescription').value.trim();
      if (!itemId) {
        if (itemType === 'SOFTWARE' && !softwareId) return showToast('Vui lòng chọn Phần mềm.', 'warning');
        if (itemType !== 'SOFTWARE' && !catalogItemId) return showToast('Vui lòng chọn hạng mục trong danh mục.', 'warning');
      }
      if (!Number.isFinite(unitPrice) || unitPrice < 0) return showToast('Đơn giá không hợp lệ.', 'warning');
      if (!capexOpex) return showToast('Vui lòng chọn CAPEX/OPEX.', 'warning');
      try {
        if (itemId) {
          await apiFetch(`/api/license/budget-rounds/${roundId}/items/${itemId}`, { method: 'PUT', body: JSON.stringify({ unitPrice, capexOpex, description }) });
          showToast('Đã cập nhật hạng mục.', 'success');
        } else {
          await apiFetch(`/api/license/budget-rounds/${roundId}/items`, { method: 'POST', body: JSON.stringify({ itemType, softwareId, catalogItemId, unitPrice, capexOpex, description }) });
          showToast('Đã thêm hạng mục vào kỳ ngân sách.', 'success');
        }
        closeLicenseModal('budgetRoundItemModal');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderBudgetRoundsList();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function deleteBudgetRoundItem(roundId, itemId) {
      const ok = await showConfirm({ title: 'Xóa hạng mục', message: 'Xóa phần mềm này khỏi kỳ ngân sách? Chỉ xóa được khi chưa có đơn vị nào dự trù.', danger: true, confirmText: 'Xóa' });
      if (!ok) return;
      try {
        await apiFetch(`/api/license/budget-rounds/${roundId}/items/${itemId}`, { method: 'DELETE' });
        showToast('Đã xóa hạng mục.', 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderBudgetRoundsList();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    // Kế hoạch cho 1 hạng mục = tổng dự trù ĐÃ DUYỆT (mọi đơn vị) quy về hạng
    // mục đó — dùng để so sánh với tổng các dòng mua thực tế (lic_budget_actuals).
    function budgetItemPlannedTotal(itemId) {
      return licenseDB.budgetRegistrations.filter(r => r.roundItemId === itemId && r.status === 'APPROVED').reduce((s, r) => s + r.totalAmount, 0);
    }
    function openBudgetActualsModal(itemId) {
      const item = licenseDB.budgetRoundItems.find(i => i.id === itemId);
      if (!item) return;
      document.getElementById('budgetActualsItemId').value = itemId;
      document.getElementById('budgetActualsItemLabel').textContent = budgetItemLabel(item);
      document.getElementById('budgetActualDate').value = '';
      document.getElementById('budgetActualVendor').value = '';
      document.getElementById('budgetActualCompany').innerHTML = '<option value="">-- Không phân bổ (mua chung) --</option>' +
        licenseDB.companies.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
      document.getElementById('budgetActualQuantity').value = '';
      document.getElementById('budgetActualUnitPrice').value = item.unitPrice ? digitsToThousands(String(item.unitPrice)) : '';
      document.getElementById('budgetActualNote').value = '';
      renderBudgetActualsModalContent();
      openLicenseModal('budgetActualsModal');
    }
    function renderBudgetActualsModalContent() {
      const itemId = Number(document.getElementById('budgetActualsItemId').value);
      const planned = budgetItemPlannedTotal(itemId);
      const rows = licenseDB.budgetActuals.filter(a => a.roundItemId === itemId).sort((a, b) => (b.purchaseDate || '').localeCompare(a.purchaseDate || ''));
      const actual = rows.reduce((s, a) => s + a.amount, 0);
      document.getElementById('budgetActualsPlanned').textContent = formatMoney(planned);
      document.getElementById('budgetActualsActual').textContent = formatMoney(actual);
      const diff = planned - actual;
      const diffEl = document.getElementById('budgetActualsDiff');
      diffEl.textContent = formatMoney(diff);
      diffEl.className = `text-sm font-bold ${diff < 0 ? 'text-red-600' : 'text-gray-800'}`;
      const tbody = document.getElementById('budgetActualsListBody');
      tbody.innerHTML = rows.length === 0
        ? `<tr><td colspan="8" class="text-center text-gray-400 p-3">Chưa ghi nhận lần mua thực tế nào.</td></tr>`
        : rows.map(a => {
            const company = a.companyId ? licenseDB.companies.find(c => c.id === a.companyId) : null;
            return `
            <tr>
              <td class="border p-1.5">${fmtDateVN(a.purchaseDate)}</td>
              <td class="border p-1.5">${escapeHtml(a.vendor || '—')}</td>
              <td class="border p-1.5">${company ? escapeHtml(company.name) : '<span class="text-gray-400">Chưa phân bổ</span>'}</td>
              <td class="border p-1.5 text-right">${a.quantity}</td>
              <td class="border p-1.5 text-right">${formatMoney(a.unitPrice)}</td>
              <td class="border p-1.5 text-right font-semibold">${formatMoney(a.amount)}</td>
              <td class="border p-1.5">${escapeHtml(a.note || '')}</td>
              <td class="border p-1.5 text-center"><button ${dc('deleteBudgetActual', a.id)} class="text-red-500 hover:text-red-700">🗑️</button></td>
            </tr>
          `;
          }).join('');
    }
    async function addBudgetActual() {
      const itemId = Number(document.getElementById('budgetActualsItemId').value);
      const purchaseDate = document.getElementById('budgetActualDate').value;
      const vendor = document.getElementById('budgetActualVendor').value.trim();
      const companyId = Number(document.getElementById('budgetActualCompany').value) || null;
      const quantity = Number(document.getElementById('budgetActualQuantity').value);
      const unitPrice = parseThousandsInput(document.getElementById('budgetActualUnitPrice').value);
      const note = document.getElementById('budgetActualNote').value.trim();
      if (!purchaseDate) return showToast('Vui lòng chọn Ngày mua.', 'warning');
      if (!Number.isFinite(quantity) || quantity <= 0) return showToast('Số lượng phải lớn hơn 0.', 'warning');
      if (!Number.isFinite(unitPrice) || unitPrice < 0) return showToast('Đơn giá không hợp lệ.', 'warning');
      try {
        await apiFetch(`/api/license/budget-round-items/${itemId}/actuals`, { method: 'POST', body: JSON.stringify({ purchaseDate, vendor, companyId, quantity, unitPrice, note }) });
        showToast('Đã ghi nhận mua thực tế.', 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        document.getElementById('budgetActualDate').value = '';
        document.getElementById('budgetActualVendor').value = '';
        document.getElementById('budgetActualCompany').value = '';
        document.getElementById('budgetActualQuantity').value = '';
        document.getElementById('budgetActualNote').value = '';
        renderBudgetActualsModalContent();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function deleteBudgetActual(id) {
      const ok = await showConfirm({ title: 'Xóa dòng mua thực tế', message: 'Xóa dòng ghi nhận mua thực tế này?', danger: true, confirmText: 'Xóa' });
      if (!ok) return;
      try {
        await apiFetch(`/api/license/budget-actuals/${id}`, { method: 'DELETE' });
        showToast('Đã xóa dòng mua thực tế.', 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderBudgetActualsModalContent();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    function populateBudgetRegFilterSelects() {
      document.getElementById('budgetRegFilterRound').innerHTML = '<option value="">-- Chọn kỳ ngân sách --</option>' +
        licenseDB.budgetRounds.map(r => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join('');
      document.getElementById('budgetRegFilterCompany').innerHTML = '<option value="">-- Tất cả công ty --</option>' +
        licenseDB.companies.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
    }
    function renderBudgetRegistrationsTable() {
      const roundId = document.getElementById('budgetRegFilterRound').value;
      const companyId = document.getElementById('budgetRegFilterCompany').value;
      const status = document.getElementById('budgetRegFilterStatus').value;
      const tbody = document.getElementById('budgetRegistrationsTableBody');
      if (!roundId) {
        tbody.innerHTML = `<tr><td colspan="11" class="text-center text-gray-500 p-6">👆 Chọn 1 Kỳ ngân sách ở trên để xem danh sách dự trù.</td></tr>`;
        renderPaginationBar('budgetRegistrationsPaginationBox', 'budgetRegistrations', 0, 'renderBudgetRegistrationsTable', { itemLabel: 'dự trù' });
        licenseRegRenderBulkBar('budgetReg');
        return;
      }
      let rows = licenseDB.budgetRegistrations.slice();
      if (roundId) rows = rows.filter(r => r.roundId === Number(roundId));
      if (companyId) rows = rows.filter(r => (companyOfOrgUnit(r.orgUnitId) || {}).id === Number(companyId));
      if (status) rows = rows.filter(r => r.status === status);
      if (rows.length === 0) {
        tbody.innerHTML = `<tr><td colspan="11" class="text-center text-gray-500 p-4">Chưa có dự trù nào.</td></tr>`;
        renderPaginationBar('budgetRegistrationsPaginationBox', 'budgetRegistrations', 0, 'renderBudgetRegistrationsTable', { itemLabel: 'dự trù' });
        licenseRegRenderBulkBar('budgetReg');
        return;
      }
      const pageOffset = (getPaginationState('budgetRegistrations').page - 1) * getPaginationState('budgetRegistrations').pageSize;
      const pageRows = paginateSlice('budgetRegistrations', rows);
      tbody.innerHTML = pageRows.map((r, i) => {
        const item = licenseDB.budgetRoundItems.find(x => x.id === r.roundItemId);
        const company = companyOfOrgUnit(r.orgUnitId);
        const isRequester = currentUser && r.createdBy && r.createdBy === currentUser.username;
        const isApprover = !!(currentUser && currentUser.perms && (currentUser.perms.admin || currentUser.perms.licenseApprover));
        const canDecide = r.status === 'PENDING' && !isRequester && isApprover;
        return `
          <tr class="hover:bg-gray-50">
            <td class="border p-2 text-center">${canDecide ? `<input type="checkbox" data-license-reg-check="budgetReg" data-id="${r.id}" ${licenseRegSelectedIds.budgetReg.has(r.id) ? 'checked' : ''} ${dchg('onLicenseRegRowCheckToggle', 'budgetReg', r.id, LIVE_CHECKED)}>` : ''}</td>
            <td class="border p-2">${pageOffset + i + 1}</td>
            <td class="border p-2">${escapeHtml(company ? company.name : '—')}</td>
            <td class="border p-2">${escapeHtml(orgUnitPath(r.orgUnitId))}</td>
            <td class="border p-2">${escapeHtml(item ? budgetItemLabel(item) : '—')}</td>
            <td class="border p-2 text-center">${r.currentQuantity}</td>
            <td class="border p-2 text-center font-semibold">${r.requestedQuantity}</td>
            <td class="border p-2 text-right">${formatMoney(r.unitPrice)}</td>
            <td class="border p-2 text-right font-semibold">${formatMoney(r.totalAmount)}</td>
            <td class="border p-2 text-center">${budgetStatusBadge(r.status)}${r.status === 'PENDING' && isRequester ? '<br><span class="text-[10px] text-gray-400">Chờ người khác duyệt</span>' : ''}${r.status === 'PENDING' && r.editRequested ? '<br><span class="text-[10px] font-bold text-blue-600">Đã yêu cầu bổ sung</span>' : ''}</td>
            <td class="border p-2 text-center whitespace-nowrap">
              ${canDecide ? `
                <button ${dc('approveBudgetRegistration', r.id)} class="px-1.5 py-0.5 rounded hover:bg-success-50 text-success-700 text-[11px] font-semibold whitespace-nowrap">Duyệt</button>
                <button ${dc('rejectBudgetRegistration', r.id)} class="px-1.5 py-0.5 rounded hover:bg-red-100 text-red-600 text-[11px] font-semibold whitespace-nowrap">Từ chối</button>
                ${!r.editRequested ? `<button ${dc('requestBudgetRegistrationSupplement', r.id)} class="px-1.5 py-0.5 rounded hover:bg-blue-50 text-blue-700 text-[11px] font-semibold whitespace-nowrap">Y/c bổ sung</button>` : ''}
              ` : ''}
              ${r.status === 'PENDING' && r.editRequested ? `<button ${dc('openBudgetRegistrationEditModal', r.id)} class="px-1.5 py-0.5 rounded hover:bg-brand-100 text-brand-700 text-[11px] font-semibold whitespace-nowrap">✏️ Sửa</button>` : ''}
              ${!canDecide && !(r.status === 'PENDING' && r.editRequested) ? '—' : ''}
            </td>
          </tr>
        `;
      }).join('');
      renderPaginationBar('budgetRegistrationsPaginationBox', 'budgetRegistrations', rows.length, 'renderBudgetRegistrationsTable', { itemLabel: 'dự trù' });
      licenseRegRenderBulkBar('budgetReg');
    }
    async function approveBudgetRegistration(id) {
      const ok = await showConfirm({ title: 'Duyệt dự trù', message: 'Duyệt dự trù ngân sách này?', confirmText: 'Duyệt' });
      if (!ok) return;
      try {
        await apiFetch(`/api/license/budget-registrations/${id}/approve`, { method: 'POST' });
        showToast('Đã duyệt dự trù.', 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderBudgetRegistrationsTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function rejectBudgetRegistration(id) {
      const ok = await showConfirm({ title: 'Từ chối dự trù', message: 'Từ chối dự trù ngân sách này?', danger: true, confirmText: 'Từ chối' });
      if (!ok) return;
      try {
        await apiFetch(`/api/license/budget-registrations/${id}/reject`, { method: 'POST' });
        showToast('Đã từ chối dự trù.', 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderBudgetRegistrationsTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function requestBudgetRegistrationSupplement(id) {
      const r = licenseDB.budgetRegistrations.find(x => x.id === id);
      if (!r) return;
      const reason = await showPrompt({
        title: 'Yêu cầu bổ sung thông tin',
        message: 'Nhập nội dung cần đơn vị dự trù bổ sung/sửa lại. Dự trù sẽ được mở khóa sửa đúng 1 lần cho tới khi họ lưu lại.',
        placeholder: 'VD: Bổ sung số lượng đúng theo nhu cầu thực tế...',
        required: true
      });
      if (reason === null) return;
      try {
        await apiFetch(`/api/license/budget-registrations/${id}/request-supplement`, { method: 'POST', body: JSON.stringify({ reason: reason.trim() }) });
        showToast('Đã gửi yêu cầu bổ sung — dự trù đã được mở khóa sửa.', 'success');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderBudgetRegistrationsTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    function openBudgetRegistrationEditModal(id) {
      const r = licenseDB.budgetRegistrations.find(x => x.id === id);
      if (!r) return;
      document.getElementById('registrationEditKind').value = 'budget';
      document.getElementById('registrationEditId').value = id;
      document.getElementById('registrationEditQuantity').value = r.requestedQuantity;
      document.getElementById('registrationEditNote').value = r.note || '';
      document.getElementById('registrationEditReasonBox').textContent = 'Dự trù này đã được người duyệt yêu cầu bổ sung — sửa lại số lượng/ghi chú rồi Lưu (chỉ sửa được 1 lần).';
      openLicenseModal('registrationEditModal');
    }
    // Số license đang được GÁN cho nhân viên trong 1 đơn vị trực thuộc (gồm cả
    // đơn vị con bên dưới) — KHÁC currentCodeCount (đếm theo tổng mã công ty sở
    // hữu), vì ở cấp đơn vị chỉ nhân viên mới xác định được org_unit, còn mã
    // license chỉ gắn với company_id.
    function currentUsageForOrgUnit(orgUnitId, softwareId) {
      const subtreeIds = new Set(orgSubtreeIds(orgUnitId));
      const empIdsInUnit = new Set(licenseDB.employees.filter(e => subtreeIds.has(e.orgUnitId)).map(e => e.id));
      return licenseDB.licenseCodeAssignments.filter(a => {
        if (!empIdsInUnit.has(a.employeeId)) return false;
        const code = licenseDB.licenseCodes.find(c => c.id === a.codeId);
        return code && code.softwareId === softwareId;
      }).length;
    }
    let budgetRegRows = [];
    let budgetRegRowSeq = 1;
    function onBudgetRegRoundOrUnitChange() {
      renderBudgetRegRows();
    }
    function renderBudgetRegRows() {
      const tbody = document.getElementById('budgetRegItemsBody');
      const orgUnitId = Number(document.getElementById('budgetRegOrgUnit').value) || null;
      const roundId = Number(document.getElementById('budgetRegRound').value) || null;
      const roundItems = roundId ? licenseDB.budgetRoundItems.filter(i => i.roundId === roundId) : [];
      if (budgetRegRows.length === 0) {
        tbody.innerHTML = `<tr><td colspan="5" class="text-center text-gray-400 p-3">Chưa có phần mềm nào — bấm "+ Thêm dòng" để bắt đầu.</td></tr>`;
      } else {
        tbody.innerHTML = budgetRegRows.map(row => {
          const usedElsewhere = new Set(budgetRegRows.filter(r => r.id !== row.id).map(r => r.roundItemId));
          const options = roundItems.filter(it => it.id === row.roundItemId || !usedElsewhere.has(it.id));
          const item = roundItems.find(it => it.id === row.roundItemId);
          const used = (orgUnitId && item && item.itemType === 'SOFTWARE') ? currentUsageForOrgUnit(orgUnitId, item.softwareId) : 0;
          const total = item ? item.unitPrice * (row.quantity || 0) : 0;
          return `
            <tr>
              <td class="border p-1.5">
                <select ${dchg('updateBudgetRegRow', row.id, 'roundItemId', LIVE_VALUE_NUM)} class="w-full border p-1 rounded text-xs bg-white">
                  ${options.map(it => `<option value="${it.id}" ${it.id === row.roundItemId ? 'selected' : ''}>${escapeHtml(budgetItemLabel(it))}</option>`).join('')}
                </select>
              </td>
              <td class="border p-1.5 text-center text-gray-500">${used}</td>
              <td class="border p-1.5"><input type="number" min="1" value="${row.quantity}" ${din('updateBudgetRegRow', row.id, 'quantity', LIVE_VALUE_NUM)} class="w-full border p-1 rounded text-xs"></td>
              <td class="border p-1.5 text-right font-semibold">${formatMoney(total)}</td>
              <td class="border p-1.5 text-center"><button type="button" ${dc('removeBudgetRegRow', row.id)} class="text-red-500 hover:text-red-700">🗑️</button></td>
            </tr>
          `;
        }).join('');
      }
      const grandTotal = budgetRegRows.reduce((sum, row) => {
        const item = roundItems.find(it => it.id === row.roundItemId);
        return sum + (item ? item.unitPrice * (row.quantity || 0) : 0);
      }, 0);
      document.getElementById('budgetRegTotal').textContent = formatMoney(grandTotal);
    }
    function updateBudgetRegRow(id, field, value) {
      const row = budgetRegRows.find(r => r.id === id);
      if (!row) return;
      row[field] = value;
      renderBudgetRegRows();
    }
    function removeBudgetRegRow(id) {
      budgetRegRows = budgetRegRows.filter(r => r.id !== id);
      renderBudgetRegRows();
    }
    function addBudgetRegRow() {
      const roundId = Number(document.getElementById('budgetRegRound').value) || null;
      const roundItems = roundId ? licenseDB.budgetRoundItems.filter(i => i.roundId === roundId) : [];
      const usedIds = new Set(budgetRegRows.map(r => r.roundItemId));
      const next = roundItems.find(it => !usedIds.has(it.id));
      if (!next) { showToast(roundItems.length === 0 ? 'Kỳ ngân sách này chưa có phần mềm nào.' : 'Đã thêm hết phần mềm có trong kỳ ngân sách này.', 'warning'); return; }
      budgetRegRows.push({ id: budgetRegRowSeq++, roundItemId: next.id, quantity: 1 });
      renderBudgetRegRows();
    }
    function openBudgetRegistrationModal() {
      const openRounds = licenseDB.budgetRounds.filter(r => r.status === 'OPEN');
      document.getElementById('budgetRegRound').innerHTML = openRounds.length
        ? openRounds.map(r => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join('')
        : '<option value="">-- Không có kỳ ngân sách nào đang mở --</option>';
      document.getElementById('budgetRegOrgUnit').innerHTML = licenseDB.orgUnits.map(u => `<option value="${u.id}">${escapeHtml(orgUnitPath(u.id))}</option>`).join('');
      document.getElementById('budgetRegNote').value = '';
      budgetRegRows = [];
      renderBudgetRegRows();
      openLicenseModal('budgetRegistrationModal');
    }
    async function saveBudgetRegistration() {
      const roundId = Number(document.getElementById('budgetRegRound').value);
      const orgUnitId = Number(document.getElementById('budgetRegOrgUnit').value);
      const note = document.getElementById('budgetRegNote').value.trim();
      if (!roundId) return showToast('Vui lòng chọn Kỳ ngân sách.', 'warning');
      if (!orgUnitId) return showToast('Vui lòng chọn Đơn vị trực thuộc.', 'warning');
      if (budgetRegRows.length === 0) return showToast('Vui lòng thêm ít nhất 1 phần mềm để dự trù.', 'warning');
      const invalidRow = budgetRegRows.find(r => !r.quantity || r.quantity < 1);
      if (invalidRow) return showToast('Vui lòng nhập Số lượng hợp lệ cho mọi dòng.', 'warning');
      const items = budgetRegRows.map(r => ({ roundItemId: r.roundItemId, requestedQuantity: r.quantity }));
      try {
        await apiFetch('/api/license/budget-registrations', { method: 'POST', body: JSON.stringify({ roundId, orgUnitId, items, note }) });
        showToast(`Đã gửi ${items.length} dự trù, chờ duyệt.`, 'success');
        closeLicenseModal('budgetRegistrationModal');
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderBudgetRegistrationsTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    // --- File Excel (.xlsx) mẫu / nhập hàng loạt -----------------------------
    // Dùng .xlsx thay cho .csv: tránh 2 lỗi kinh điển khi thao tác CSV bằng Excel
    // tiếng Việt — (1) Excel ở máy dùng vùng miền Việt Nam mặc định tách cột
    // theo dấu ";" (vì dấu "," được dùng làm dấu thập phân), nên mở CSV chuẩn
    // (dùng ",") bị dồn hết dữ liệu vào 1 cột; (2) khi sửa rồi bấm Lưu, Excel
    // thường ghi đè file bằng bảng mã ANSI hệ thống thay vì UTF-8 khiến tiếng
    // Việt có dấu bị vỡ chữ ở lần mở sau. File .xlsx lưu chuỗi ký tự trực tiếp
    // trong cấu trúc riêng, không qua dấu phân tách hay bảng mã nên tránh được
    // cả hai lỗi trên. Dùng thư viện ExcelJS tự lưu trữ tại /vendor (không gọi
    // CDN ngoài) — xem thẻ <script> nạp ở đầu file.
    // Chống Excel/CSV Formula Injection: dữ liệu xuất ra thường lấy trực tiếp
    // từ các trường tự do do người dùng nhập (tên, mô tả, ghi chú...). Nếu 1
    // ô bắt đầu bằng = + - @ (ký tự khởi đầu công thức trong Excel), phần mềm
    // bảng tính khi mở file có thể diễn giải nhầm thành công thức và thực thi
    // (VD =HYPERLINK(...), =cmd|'/c calc'!A1) trên máy người mở file (thường
    // là Admin xuất báo cáo). Thêm tiền tố nháy đơn buộc luôn hiểu là văn bản.
    function sanitizeXlsxCellValue(v) {
      if (typeof v === 'string' && /^[=+\-@]/.test(v)) return "'" + v;
      return v;
    }
    async function downloadXlsxFile(filename, headerRow, dataRows) {
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('Sheet1');
      ws.addRow(headerRow.map(sanitizeXlsxCellValue));
      ws.getRow(1).font = { bold: true };
      dataRows.forEach(r => ws.addRow(Array.isArray(r) ? r.map(sanitizeXlsxCellValue) : r));
      ws.columns.forEach(col => {
        let maxLen = 10;
        col.eachCell({ includeEmpty: true }, cell => { maxLen = Math.max(maxLen, String(cell.value ?? '').length); });
        col.width = Math.min(maxLen + 2, 60);
      });
      const buf = await wb.xlsx.writeBuffer();
      const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
    }
    // Giống downloadXlsxFile nhưng ghi nhiều sheet trong CÙNG 1 file — dùng
    // cho các báo cáo có nhiều lát cắt số liệu (VD: báo cáo đa chiều theo
    // Loại công ty/Tháng/OPEX-CAPEX) để người dùng có 1 file Excel duy nhất
    // gửi đi thay vì tải rời từng biểu đồ. sheets = [{name, header, rows}].
    async function downloadMultiSheetXlsxFile(filename, sheets) {
      const wb = new ExcelJS.Workbook();
      sheets.forEach(({ name, header, rows }) => {
        const ws = wb.addWorksheet(String(name).slice(0, 31)); // Excel giới hạn tên sheet tối đa 31 ký tự
        ws.addRow(header.map(sanitizeXlsxCellValue));
        ws.getRow(1).font = { bold: true };
        rows.forEach(r => ws.addRow(Array.isArray(r) ? r.map(sanitizeXlsxCellValue) : r));
        ws.columns.forEach(col => {
          let maxLen = 10;
          col.eachCell({ includeEmpty: true }, cell => { maxLen = Math.max(maxLen, String(cell.value ?? '').length); });
          col.width = Math.min(maxLen + 2, 60);
        });
      });
      const buf = await wb.xlsx.writeBuffer();
      const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
    }
    // ExcelJS không luôn trả về chuỗi/số thuần cho cell.value — Excel hay tự
    // động biến ô email/URL thành hyperlink (VD gõ "a@b.com" rồi Excel tự
    // format thành link mailto:), khi đó .value là OBJECT dạng {text,
    // hyperlink}, không phải string. Công thức, rich text, ô lỗi cũng trả về
    // object tương tự. String(object) sẽ ra "[object Object]" nếu không xử lý
    // riêng — đây là nguyên nhân lỗi "báo object" khi nhập Excel.
    function xlsxCellToText(v) {
      if (v === undefined || v === null) return '';
      if (v instanceof Date) return v.toISOString().slice(0, 10);
      if (typeof v === 'object') {
        if (typeof v.text === 'string') return v.text.trim(); // hyperlink: {text, hyperlink}
        if (Array.isArray(v.richText)) return v.richText.map(r => r.text || '').join('').trim();
        if (v.result !== undefined) return xlsxCellToText(v.result); // formula: {formula, result}
        if (v.error !== undefined) return ''; // ô lỗi công thức (#REF!, #N/A...)
        return '';
      }
      return String(v).trim();
    }
    async function readXlsxRows(file, headerKeys, headerLabels) {
      const buf = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (evt) => resolve(evt.target.result);
        reader.onerror = () => reject(new Error('Không thể đọc file.'));
        reader.readAsArrayBuffer(file);
      });
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(buf);
      const ws = wb.worksheets[0];
      const rows = [];
      if (!ws) return rows;

      // Đối chiếu ĐÚNG tên + số lượng + thứ tự cột tiêu đề với mẫu file mong
      // đợi trước khi đọc dữ liệu. Trước đây đọc thẳng theo VỊ TRÍ cột, không
      // soi dòng tiêu đề — nên file sai định dạng (thiếu/thừa cột, VD lỡ tải
      // nhầm mẫu "Theo Khối/Phòng/Ban" 5 cột lên khi đang ở chế độ "Theo Công
      // ty" chỉ cần 3 cột) vẫn bị đọc lệch cột trong im lặng, dẫn tới gán
      // nhầm dữ liệu (mã công ty lọt vào cột email...) mà không báo lỗi gì.
      const labels = headerLabels || headerKeys;
      const headerRow = ws.getRow(1);
      const actualHeaders = [];
      for (let i = 1; i <= Math.max(headerRow.cellCount, labels.length); i++) {
        actualHeaders.push(xlsxCellToText(headerRow.getCell(i).value));
      }
      while (actualHeaders.length && !actualHeaders[actualHeaders.length - 1]) actualHeaders.pop();
      const norm = s => String(s || '').trim().toLowerCase();
      const headerOk = actualHeaders.length === labels.length && labels.every((lb, idx) => norm(actualHeaders[idx]) === norm(lb));
      if (!headerOk) {
        throw new Error(`File không đúng định dạng mẫu — cần đúng ${labels.length} cột theo đúng thứ tự: ${labels.join(', ')}. File bạn tải lên có cột: ${actualHeaders.join(', ') || '(trống)'}. Vui lòng tải đúng mẫu, không thêm/bớt/đổi thứ tự cột.`);
      }

      ws.eachRow((row, rowNumber) => {
        if (rowNumber === 1) return; // bỏ qua dòng tiêu đề
        const values = row.values.slice(1); // row.values của ExcelJS có index[0] rỗng
        const obj = {};
        headerKeys.forEach((key, idx) => {
          obj[key] = xlsxCellToText(values[idx]);
        });
        rows.push(obj);
      });
      return rows;
    }
    function reportImportErrors(errors) {
      if (!errors || errors.length === 0) return;
      showToast(`Có ${errors.length} dòng lỗi: ${errors.slice(0, 3).join(' | ')}${errors.length > 3 ? '...' : ''}`, 'warning');
    }

    // Dùng chung cho MỌI màn hình nhập Excel có khả năng trùng dữ liệu đã có
    // (Tổ chức công ty/Nhân viên module License, Ngân sách, Đầu mục CNTT) —
    // server trả về needsConfirmation+duplicateLabels ở lượt gọi đầu (KHÔNG
    // ghi gì) khi phát hiện trùng; hàm này hỏi người dùng qua 2 hộp thoại xác
    // nhận nối tiếp (tận dụng showConfirm sẵn có, không cần thêm modal riêng):
    // hộp 1 hỏi có muốn Ghi đè không, nếu Hủy thì hộp 2 hỏi có muốn Bỏ qua
    // (chỉ nhập dòng mới) không, Hủy tiếp thì dừng hẳn, không nhập gì cả.
    // Trả về 'overwrite' | 'skip' | null (null = người dùng chọn dừng hẳn).
    async function resolveXlsxDuplicateAction(duplicateCount, duplicateLabels) {
      const sample = (duplicateLabels || []).slice(0, 5).join('; ') + ((duplicateLabels || []).length > 5 ? `; ... (và ${duplicateLabels.length - 5} mục khác)` : '');
      const overwrite = await showConfirm({
        title: 'Phát hiện dữ liệu trùng',
        message: `Có ${duplicateCount} dòng trùng với dữ liệu đã có trong hệ thống:\n${sample}\n\nBấm "Ghi đè" để cập nhật các dòng này theo file mới, hoặc "Hủy" để chọn cách xử lý khác.`,
        confirmText: 'Ghi đè (cập nhật)'
      });
      if (overwrite) return 'overwrite';
      const skip = await showConfirm({
        title: 'Bỏ qua dòng trùng?',
        message: `Bỏ qua ${duplicateCount} dòng trùng (giữ nguyên dữ liệu hiện có), chỉ nhập các dòng dữ liệu mới? Bấm "Hủy" để dừng lại, không nhập gì cả.`,
        confirmText: 'Bỏ qua & Tiếp tục'
      });
      return skip ? 'skip' : null;
    }

    function downloadOrgUnitTemplate() {
      downloadXlsxFile('mau_to_chuc_cong_ty.xlsx',
        ['ma_cong_ty', 'ten_cong_ty', 'ten_don_vi', 'cap', 'don_vi_cha'],
        [
          ['SV', 'Công ty Cổ phần Đầu tư Sao Việt', 'Khối Kinh doanh', 'Khối', ''],
          ['SV', 'Công ty Cổ phần Đầu tư Sao Việt', 'Ban Bán hàng', 'Ban', 'Khối Kinh doanh'],
        ]);
    }
    // (Trực thuộc công ty, để trống cột don_vi) Dòng ví dụ thứ 2 để trống
    // don_vi — công ty chưa/không chia đơn vị con vẫn nhập được, org_unit_id
    // lưu NULL thật sự (không tạo đơn vị "ảo" nào cho công ty đó).
    function downloadEmployeeTemplate() {
      downloadXlsxFile('mau_nhan_vien.xlsx',
        ['ma_nv', 'ho_ten', 'chuc_danh', 'ma_cong_ty', 'don_vi', 'email'],
        [
          ['SV-004', 'Nguyễn Văn Example', 'Chuyên viên', 'SV', 'Phòng Bán hàng Miền Bắc', 'example@saoviet.vn'],
          ['SV-005', 'Trần Thị Example2', 'Chuyên viên', 'SV', '', 'example2@saoviet.vn'],
        ]);
    }

    function exportOrgUnitsXlsx() {
      const rows = [];
      licenseDB.companies.forEach(co => {
        const unitsOfCompany = licenseDB.orgUnits.filter(u => u.companyId === co.id);
        const byId = new Map(unitsOfCompany.map(u => [u.id, u]));
        function depth(u) {
          let d = 0, cur = u;
          while (cur && cur.parentId && byId.has(cur.parentId)) { cur = byId.get(cur.parentId); d++; if (d > 20) break; }
          return d;
        }
        const sorted = [...unitsOfCompany].sort((a, b) => depth(a) - depth(b));
        if (sorted.length === 0) {
          rows.push([co.code, co.name, '', '', '']);
        } else {
          sorted.forEach(u => {
            const parent = u.parentId ? byId.get(u.parentId) : null;
            rows.push([co.code, co.name, u.name, u.levelLabel, parent ? parent.name : '']);
          });
        }
      });
      downloadXlsxFile(`to_chuc_cong_ty_export_${Date.now()}.xlsx`, ['ma_cong_ty', 'ten_cong_ty', 'ten_don_vi', 'cap', 'don_vi_cha'], rows);
    }
    async function importOrgUnitsXlsx(e) {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const rows = await readXlsxRows(file, ['ma_cong_ty', 'ten_cong_ty', 'ten_don_vi', 'cap', 'don_vi_cha']);
        let result = await apiFetch('/api/license/org-units/import', { method: 'POST', body: JSON.stringify({ rows }) });
        if (result.needsConfirmation) {
          const duplicateAction = await resolveXlsxDuplicateAction(result.duplicateCount, result.duplicateLabels);
          if (!duplicateAction) { e.target.value = ''; return; }
          result = await apiFetch('/api/license/org-units/import', { method: 'POST', body: JSON.stringify({ rows, duplicateAction }) });
        }
        showToast(`Đã nhập ${result.companiesCreated} công ty mới${result.companiesUpdated ? `, cập nhật ${result.companiesUpdated}` : ''}, ${result.unitsCreated} đơn vị mới${result.unitsUpdated ? `, cập nhật ${result.unitsUpdated}` : ''}.`, 'success');
        reportImportErrors(result.errors);
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        renderCompanyList();
      } catch (err) {
        showToast(err.message || 'Không thể nhập file Excel.', 'danger');
      }
      e.target.value = '';
    }
    async function importEmployeesXlsx(e) {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const rows = await readXlsxRows(file, ['ma_nv', 'ho_ten', 'chuc_danh', 'ma_cong_ty', 'don_vi', 'email']);
        let result = await apiFetch('/api/license/employees/import', { method: 'POST', body: JSON.stringify({ rows }) });
        if (result.needsConfirmation) {
          const duplicateAction = await resolveXlsxDuplicateAction(result.duplicateCount, result.duplicateLabels);
          if (!duplicateAction) { e.target.value = ''; return; }
          result = await apiFetch('/api/license/employees/import', { method: 'POST', body: JSON.stringify({ rows, duplicateAction }) });
        }
        showToast(`Đã nhập ${result.created} nhân viên mới, cập nhật ${result.updated}${result.skipped ? `, bỏ qua ${result.skipped} dòng trùng` : ''}.`, 'success');
        reportImportErrors(result.errors);
        licenseDB.loaded = false;
        await loadLicenseBootstrapData();
        populateCompanyFilterSelects();
        renderLicenseEmployees();
      } catch (err) {
        showToast(err.message || 'Không thể nhập file Excel.', 'danger');
      }
      e.target.value = '';
    }

    // ===================== Cổng tự phục vụ (Ngân sách + Kỳ mua) =====================
    async function loadLicensePortalBootstrapData() {
      if (licensePortalDB.loaded) return;
      const data = await apiFetch('/api/license/portal/bootstrap');
      licensePortalDB.scope = data.scope || null;
      licensePortalDB.companies = data.companies || [];
      licensePortalDB.orgUnits = data.orgUnits || [];
      licensePortalDB.softwareCatalog = data.softwareCatalog || [];
      licensePortalDB.purchaseRounds = data.purchaseRounds || [];
      licensePortalDB.purchaseRoundItems = data.purchaseRoundItems || [];
      licensePortalDB.purchaseRegistrations = data.purchaseRegistrations || [];
      licensePortalDB.budgetRounds = data.budgetRounds || [];
      licensePortalDB.budgetRoundItems = data.budgetRoundItems || [];
      licensePortalDB.budgetRegistrations = data.budgetRegistrations || [];
      licensePortalDB.budgetItemCatalog = data.budgetItemCatalog || [];
      licensePortalDB.licenseUsage = data.licenseUsage || [];
      licensePortalDB.loaded = true;
      document.getElementById('portalScopeLabel').textContent = data.scope ? data.scope.label : '—';
    }
    function switchPortalSubTab(sub) {
      const subs = { budget: 'portalSubBudget', purchase: 'portalSubPurchase' };
      const btns = { budget: 'btnPortalSubBudget', purchase: 'btnPortalSubPurchase' };
      Object.keys(subs).forEach(key => {
        document.getElementById(subs[key]).classList.toggle('hidden', key !== sub);
        document.getElementById(btns[key]).classList.toggle('active', key === sub);
      });
      loadLicensePortalBootstrapData().then(() => {
        if (sub === 'budget') renderPortalBudget();
        if (sub === 'purchase') renderPortalPurchase();
      });
    }
    function renderPortalBudget() {
      const container = document.getElementById('portalBudgetRoundsContainer');
      if (licensePortalDB.budgetRounds.length === 0) {
        container.innerHTML = `<div class="text-center text-gray-500 text-sm p-6 border rounded bg-gray-50">Chưa có Kỳ ngân sách nào trong phạm vi của bạn.</div>`;
      } else {
        container.innerHTML = licensePortalDB.budgetRounds.map(r => {
          const items = licensePortalDB.budgetRoundItems.filter(i => i.roundId === r.id);
          const isOpen = r.status === 'OPEN';
          return `
            <div class="bg-white border rounded-lg shadow-sm overflow-hidden">
              <div class="flex items-center gap-2 px-4 py-3 bg-amber-50 border-b">
                <h3 class="font-bold text-amber-900 text-sm">${escapeHtml(r.name)}</h3>
                <span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${isOpen ? 'text-green-700 bg-green-100' : 'text-gray-600 bg-gray-200'}">${isOpen ? 'Đang mở' : 'Đã đóng'}</span>
              </div>
              <div class="p-3">
                ${r.note ? `<p class="text-xs text-gray-500 mb-2">${escapeHtml(r.note)}</p>` : ''}
                ${items.length === 0 ? `<div class="text-xs text-gray-400">Chưa có hạng mục nào trong kỳ này.</div>` : `
                  <table class="w-full text-xs border-collapse">
                    <thead><tr class="bg-gray-50 text-left"><th class="border p-1.5">Hạng mục</th><th class="border p-1.5">Loại</th><th class="border p-1.5 text-right">Đơn giá dự kiến</th></tr></thead>
                    <tbody>
                      ${items.map(i => `<tr><td class="border p-1.5">${escapeHtml(budgetItemLabel(i))}</td><td class="border p-1.5">${budgetItemTypeBadge(i)}</td><td class="border p-1.5 text-right">${formatMoney(i.unitPrice)}</td></tr>`).join('')}
                    </tbody>
                  </table>
                `}
              </div>
            </div>
          `;
        }).join('');
      }
      const rows = licensePortalDB.budgetRegistrations;
      const tbody = document.getElementById('portalBudgetRegTableBody');
      tbody.innerHTML = rows.length === 0
        ? `<tr><td colspan="5" class="text-center text-gray-400 p-3">Chưa gửi dự trù nào.</td></tr>`
        : rows.map(r => {
            const round = licensePortalDB.budgetRounds.find(x => x.id === r.roundId);
            const item = licensePortalDB.budgetRoundItems.find(x => x.id === r.roundItemId);
            const unit = licensePortalDB.orgUnits.find(u => u.id === r.orgUnitId);
            return `<tr>
              <td class="border p-1.5">${escapeHtml(round ? round.name : '—')}</td>
              <td class="border p-1.5">${escapeHtml(unit ? unit.name : '—')}</td>
              <td class="border p-1.5">${escapeHtml(item ? budgetItemLabel(item) : '—')}</td>
              <td class="border p-1.5 text-center">${r.requestedQuantity}</td>
              <td class="border p-1.5 text-center">${purchaseStatusBadge(r.status)}</td>
            </tr>`;
          }).join('');
    }
    function renderPortalPurchase() {
      const container = document.getElementById('portalPurchaseRoundsContainer');
      if (licensePortalDB.purchaseRounds.length === 0) {
        container.innerHTML = `<div class="text-center text-gray-500 text-sm p-6 border rounded bg-gray-50">Chưa có Kỳ mua nào trong phạm vi của bạn.</div>`;
      } else {
        container.innerHTML = licensePortalDB.purchaseRounds.map(r => {
          const items = licensePortalDB.purchaseRoundItems.filter(i => i.roundId === r.id);
          const isOpen = r.status === 'OPEN';
          return `
            <div class="bg-white border rounded-lg shadow-sm overflow-hidden">
              <div class="flex items-center gap-2 px-4 py-3 bg-teal-50 border-b">
                <h3 class="font-bold text-teal-900 text-sm">${escapeHtml(r.name)}</h3>
                <span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${isOpen ? 'text-green-700 bg-green-100' : 'text-gray-600 bg-gray-200'}">${isOpen ? 'Đang mở' : 'Đã đóng'}</span>
              </div>
              <div class="p-3">
                ${r.note ? `<p class="text-xs text-gray-500 mb-2">${escapeHtml(r.note)}</p>` : ''}
                ${items.length === 0 ? `<div class="text-xs text-gray-400">Chưa có phần mềm nào trong kỳ này.</div>` : `
                  <table class="w-full text-xs border-collapse">
                    <thead><tr class="bg-gray-50 text-left"><th class="border p-1.5">Phần mềm</th><th class="border p-1.5 text-right">Đơn giá</th><th class="border p-1.5">Hết hạn</th></tr></thead>
                    <tbody>
                      ${items.map(i => {
                        const sw = licensePortalDB.softwareCatalog.find(s => s.id === i.softwareId);
                        return `<tr><td class="border p-1.5">${escapeHtml(sw ? sw.name : '—')}</td><td class="border p-1.5 text-right">${formatMoney(i.unitPrice)}</td><td class="border p-1.5">${expiryLabel(i.expiryDate)}</td></tr>`;
                      }).join('')}
                    </tbody>
                  </table>
                `}
              </div>
            </div>
          `;
        }).join('');
      }
      const rows = licensePortalDB.purchaseRegistrations;
      const tbody = document.getElementById('portalPurchaseRegTableBody');
      tbody.innerHTML = rows.length === 0
        ? `<tr><td colspan="5" class="text-center text-gray-400 p-3">Chưa gửi đăng ký nào.</td></tr>`
        : rows.map(r => {
            const round = licensePortalDB.purchaseRounds.find(x => x.id === r.roundId);
            const item = licensePortalDB.purchaseRoundItems.find(x => x.id === r.roundItemId);
            const sw = item ? licensePortalDB.softwareCatalog.find(s => s.id === item.softwareId) : null;
            return `<tr>
              <td class="border p-1.5">${escapeHtml(round ? round.name : '—')}</td>
              <td class="border p-1.5">${escapeHtml(sw ? sw.name : '—')}</td>
              <td class="border p-1.5 text-center">${r.requestedQuantity}</td>
              <td class="border p-1.5 text-right">${formatMoney(r.totalAmount)}</td>
              <td class="border p-1.5 text-center">${purchaseStatusBadge(r.status)}</td>
            </tr>`;
          }).join('');
    }

    // --- Modal Lập dự trù ngân sách (Cổng tự phục vụ) ---
    let portalBudgetRegRows = [];
    let portalBudgetRegRowSeq = 1;
    function openPortalBudgetRegModal() {
      const openRounds = licensePortalDB.budgetRounds.filter(r => r.status === 'OPEN');
      document.getElementById('portalBudgetRegRound').innerHTML = openRounds.length
        ? openRounds.map(r => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join('')
        : '<option value="">-- Không có kỳ nào đang mở --</option>';
      document.getElementById('portalBudgetRegOrgUnit').innerHTML = licensePortalDB.orgUnits.length
        ? licensePortalDB.orgUnits.map(u => `<option value="${u.id}">${escapeHtml(u.name)}</option>`).join('')
        : '<option value="">-- Không có đơn vị --</option>';
      document.getElementById('portalBudgetRegNote').value = '';
      portalBudgetRegRows = [];
      renderPortalBudgetRegRows();
      openLicenseModal('portalBudgetRegModal');
    }
    function onPortalBudgetRegChange() { renderPortalBudgetRegRows(); }
    function renderPortalBudgetRegRows() {
      const tbody = document.getElementById('portalBudgetRegItemsBody');
      const roundId = Number(document.getElementById('portalBudgetRegRound').value) || null;
      const roundItems = roundId ? licensePortalDB.budgetRoundItems.filter(i => i.roundId === roundId) : [];
      tbody.innerHTML = portalBudgetRegRows.length === 0
        ? `<tr><td colspan="3" class="text-center text-gray-400 p-3">Chưa có phần mềm nào — bấm "+ Thêm dòng" để bắt đầu.</td></tr>`
        : portalBudgetRegRows.map(row => {
            const usedElsewhere = new Set(portalBudgetRegRows.filter(r => r.id !== row.id).map(r => r.roundItemId));
            const options = roundItems.filter(it => it.id === row.roundItemId || !usedElsewhere.has(it.id));
            return `
              <tr>
                <td class="border p-1.5">
                  <select ${dchg('updatePortalBudgetRegRow', row.id, 'roundItemId', LIVE_VALUE_NUM)} class="w-full border p-1 rounded text-xs bg-white">
                    ${options.map(it => `<option value="${it.id}" ${it.id === row.roundItemId ? 'selected' : ''}>${escapeHtml(budgetItemLabel(it))}</option>`).join('')}
                  </select>
                </td>
                <td class="border p-1.5"><input type="number" min="1" value="${row.quantity}" ${din('updatePortalBudgetRegRow', row.id, 'quantity', LIVE_VALUE_NUM)} class="w-full border p-1 rounded text-xs"></td>
                <td class="border p-1.5 text-center"><button type="button" ${dc('removePortalBudgetRegRow', row.id)} class="text-red-500 hover:text-red-700">🗑️</button></td>
              </tr>
            `;
          }).join('');
    }
    function updatePortalBudgetRegRow(id, field, value) {
      const row = portalBudgetRegRows.find(r => r.id === id);
      if (!row) return;
      row[field] = value;
      renderPortalBudgetRegRows();
    }
    function removePortalBudgetRegRow(id) {
      portalBudgetRegRows = portalBudgetRegRows.filter(r => r.id !== id);
      renderPortalBudgetRegRows();
    }
    function addPortalBudgetRegRow() {
      const roundId = Number(document.getElementById('portalBudgetRegRound').value) || null;
      const roundItems = roundId ? licensePortalDB.budgetRoundItems.filter(i => i.roundId === roundId) : [];
      const usedIds = new Set(portalBudgetRegRows.map(r => r.roundItemId));
      const next = roundItems.find(it => !usedIds.has(it.id));
      if (!next) { showToast('Đã thêm hết danh mục phần mềm của kỳ này.', 'warning'); return; }
      portalBudgetRegRows.push({ id: portalBudgetRegRowSeq++, roundItemId: next.id, quantity: 1 });
      renderPortalBudgetRegRows();
    }
    async function savePortalBudgetRegistration() {
      const roundId = Number(document.getElementById('portalBudgetRegRound').value) || null;
      const orgUnitId = Number(document.getElementById('portalBudgetRegOrgUnit').value) || null;
      const note = document.getElementById('portalBudgetRegNote').value.trim();
      if (!roundId) return showToast('Vui lòng chọn Kỳ ngân sách.', 'warning');
      if (!orgUnitId) return showToast('Vui lòng chọn Đơn vị.', 'warning');
      if (portalBudgetRegRows.length === 0) return showToast('Vui lòng thêm ít nhất 1 phần mềm.', 'warning');
      const items = portalBudgetRegRows.map(r => ({ roundItemId: r.roundItemId, requestedQuantity: r.quantity }));
      try {
        await apiFetch('/api/license/budget-registrations', { method: 'POST', body: JSON.stringify({ roundId, orgUnitId, items, note }) });
        showToast(`Đã gửi dự trù ngân sách với ${items.length} phần mềm, chờ duyệt.`, 'success');
        closeLicenseModal('portalBudgetRegModal');
        licensePortalDB.loaded = false;
        await loadLicensePortalBootstrapData();
        renderPortalBudget();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    // --- Modal Đăng ký mua bản quyền (Cổng tự phục vụ) ---
    let portalPurchaseRegRows = [];
    let portalPurchaseRegRowSeq = 1;
    function openPortalPurchaseRegModal() {
      const openRounds = licensePortalDB.purchaseRounds.filter(r => r.status === 'OPEN');
      document.getElementById('portalPurchaseRegRound').innerHTML = openRounds.length
        ? openRounds.map(r => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join('')
        : '<option value="">-- Không có kỳ nào đang mở --</option>';
      document.getElementById('portalPurchaseRegNote').value = '';
      portalPurchaseRegRows = [];
      renderPortalPurchaseRegRows();
      openLicenseModal('portalPurchaseRegModal');
    }
    function portalCurrentCodeCount(companyId, softwareId) {
      const u = licensePortalDB.licenseUsage.find(x => x.companyId === companyId && x.softwareId === softwareId);
      return u ? u.count : 0;
    }
    function onPortalPurchaseRegChange() { renderPortalPurchaseRegRows(); }
    function renderPortalPurchaseRegRows() {
      const tbody = document.getElementById('portalPurchaseRegItemsBody');
      const roundId = Number(document.getElementById('portalPurchaseRegRound').value) || null;
      const round = roundId ? licensePortalDB.purchaseRounds.find(r => r.id === roundId) : null;
      const isNew = !!round && round.roundType === 'NEW';
      const companyId = licensePortalDB.companies[0] ? licensePortalDB.companies[0].id : null;
      document.getElementById('portalPurchaseRegQuantityHeader').textContent = isNew ? 'SL mua thêm' : 'Số lượng';
      const roundItems = roundId ? licensePortalDB.purchaseRoundItems.filter(i => i.roundId === roundId) : [];
      tbody.innerHTML = portalPurchaseRegRows.length === 0
        ? `<tr><td colspan="5" class="text-center text-gray-400 p-3">Chưa có phần mềm nào — bấm "+ Thêm dòng" để bắt đầu.</td></tr>`
        : portalPurchaseRegRows.map(row => {
            const usedElsewhere = new Set(portalPurchaseRegRows.filter(r => r.id !== row.id).map(r => r.roundItemId));
            const options = roundItems.filter(it => it.id === row.roundItemId || !usedElsewhere.has(it.id));
            const item = roundItems.find(it => it.id === row.roundItemId);
            const used = (companyId && item) ? portalCurrentCodeCount(companyId, item.softwareId) : 0;
            const total = item ? item.unitPrice * (row.quantity || 0) : 0;
            return `
              <tr>
                <td class="border p-1.5">
                  <select ${dchg('updatePortalPurchaseRegRow', row.id, 'roundItemId', LIVE_VALUE_NUM)} class="w-full border p-1 rounded text-xs bg-white">
                    ${options.map(it => {
                      const s = licensePortalDB.softwareCatalog.find(x => x.id === it.softwareId);
                      return `<option value="${it.id}" ${it.id === row.roundItemId ? 'selected' : ''}>${escapeHtml(s ? s.name : '—')}</option>`;
                    }).join('')}
                  </select>
                </td>
                <td class="border p-1.5 text-center text-gray-500">${used}</td>
                <td class="border p-1.5"><input type="number" min="1" value="${row.quantity}" ${din('updatePortalPurchaseRegRow', row.id, 'quantity', LIVE_VALUE_NUM)} class="w-full border p-1 rounded text-xs"></td>
                <td class="border p-1.5 text-right font-semibold">${formatMoney(total)}</td>
                <td class="border p-1.5 text-center"><button type="button" ${dc('removePortalPurchaseRegRow', row.id)} class="text-red-500 hover:text-red-700">🗑️</button></td>
              </tr>
            `;
          }).join('');
      const grandTotal = portalPurchaseRegRows.reduce((sum, row) => {
        const item = roundItems.find(it => it.id === row.roundItemId);
        return sum + (item ? item.unitPrice * (row.quantity || 0) : 0);
      }, 0);
      document.getElementById('portalPurchaseRegTotal').textContent = formatMoney(grandTotal);
    }
    function updatePortalPurchaseRegRow(id, field, value) {
      const row = portalPurchaseRegRows.find(r => r.id === id);
      if (!row) return;
      row[field] = value;
      renderPortalPurchaseRegRows();
    }
    function removePortalPurchaseRegRow(id) {
      portalPurchaseRegRows = portalPurchaseRegRows.filter(r => r.id !== id);
      renderPortalPurchaseRegRows();
    }
    function addPortalPurchaseRegRow() {
      const roundId = Number(document.getElementById('portalPurchaseRegRound').value) || null;
      const roundItems = roundId ? licensePortalDB.purchaseRoundItems.filter(i => i.roundId === roundId) : [];
      const usedIds = new Set(portalPurchaseRegRows.map(r => r.roundItemId));
      const next = roundItems.find(it => !usedIds.has(it.id));
      if (!next) { showToast('Đã thêm hết danh mục phần mềm của kỳ này.', 'warning'); return; }
      portalPurchaseRegRows.push({ id: portalPurchaseRegRowSeq++, roundItemId: next.id, quantity: 1 });
      renderPortalPurchaseRegRows();
    }
    async function savePortalPurchaseRegistration() {
      const roundId = Number(document.getElementById('portalPurchaseRegRound').value) || null;
      const note = document.getElementById('portalPurchaseRegNote').value.trim();
      if (!roundId) return showToast('Vui lòng chọn Kỳ mua.', 'warning');
      if (portalPurchaseRegRows.length === 0) return showToast('Vui lòng thêm ít nhất 1 phần mềm.', 'warning');
      if (licensePortalDB.companies.length === 0) return showToast('Tài khoản chưa xác định được công ty.', 'danger');
      const companyId = licensePortalDB.companies[0].id;
      const items = portalPurchaseRegRows.map(r => ({ roundItemId: r.roundItemId, requestedQuantity: r.quantity }));
      try {
        await apiFetch('/api/license/registrations', { method: 'POST', body: JSON.stringify({ roundId, companyId, items, note }) });
        showToast(`Đã gửi đăng ký mua với ${items.length} phần mềm, chờ duyệt.`, 'success');
        closeLicenseModal('portalPurchaseRegModal');
        licensePortalDB.loaded = false;
        await loadLicensePortalBootstrapData();
        renderPortalPurchase();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    // ===================== Module Báo cáo =====================
    const reportsDB = { doc: null, license: null, budget2: null };
    const REPORT_COLORS = { doc: '#2563eb', license: '#0d9488', budget: '#d97706', good: '#16a34a', warn: '#d97706', crit: '#dc2626', neutral: '#94a3b8' };

    function switchReportsSubsystem(sub) {
      document.getElementById('reportsDocPane').classList.toggle('hidden', sub !== 'doc');
      document.getElementById('reportsLicensePane').classList.toggle('hidden', sub !== 'license');
      document.getElementById('reportsBudget2Pane').classList.toggle('hidden', sub !== 'budget2');
      document.getElementById('btnReportsSubDoc').classList.toggle('active', sub === 'doc');
      document.getElementById('btnReportsSubLicense').classList.toggle('active', sub === 'license');
      document.getElementById('btnReportsSubBudget2').classList.toggle('active', sub === 'budget2');
      if (sub === 'doc') loadDocReport();
      else if (sub === 'license') loadLicenseReport();
      else loadBudget2Report();
    }
    // Nút "Xem đầy đủ" trong tab Ngân sách của Dashboard — nhảy thẳng sang
    // đúng tab Báo cáo chi tiết trong module Quản lý Ngân sách (nhiều năm,
    // đầy đủ bộ lọc/phân trang) thay vì lặp lại toàn bộ UI đó ở đây.
    function goToBudget2FullReport() {
      switchTab('budget2');
      switchBudget2SubTab('reports');
    }

    async function loadDocReport() {
      if (!reportsDB.doc) {
        try { reportsDB.doc = await apiFetch('/api/reports/docs'); }
        catch (err) { showToast(err.message || 'Không thể tải báo cáo tài liệu.', 'danger'); return; }
      }
      const d = reportsDB.doc;
      document.getElementById('repDocTotal').textContent = d.totals.total;
      document.getElementById('repDocPending').textContent = d.totals.pending;
      document.getElementById('repDocApproved').textContent = d.totals.approved;
      document.getElementById('repDocRejected').textContent = d.totals.rejected;
      reportBarChart('chartDocDept', d.byDept.map(x => ({ label: x.dept, value: x.count })), { color: REPORT_COLORS.doc });
      reportStatusBar('chartDocStatus', [
        { label: 'Đã duyệt', value: d.totals.approved, color: REPORT_COLORS.good },
        { label: 'Chờ duyệt', value: d.totals.pending, color: REPORT_COLORS.warn },
        { label: 'Từ chối', value: d.totals.rejected, color: REPORT_COLORS.crit },
      ]);
      reportBarChart('chartDocStep', d.avgDaysByStep.map(x => ({ label: `Bước ${x.stepOrder}`, value: x.avgDays })), { color: REPORT_COLORS.doc, unit: ' ngày' });
    }

    async function loadLicenseReport() {
      if (!reportsDB.license) {
        try { reportsDB.license = await apiFetch('/api/reports/license'); }
        catch (err) { showToast(err.message || 'Không thể tải báo cáo bản quyền.', 'danger'); return; }
      }
      const d = reportsDB.license;
      document.getElementById('repLicTotal').textContent = d.totals.totalCodes;
      document.getElementById('repLicAssigned').textContent = d.totals.assignedCodes;
      document.getElementById('repLicFree').textContent = d.totals.freeCodes;
      document.getElementById('repLicExpiring').textContent = d.totals.expiringSoon;

      const alertBox = document.getElementById('repControlAlert');
      if (d.controlAlertCount > 0) {
        alertBox.classList.remove('hidden');
        document.getElementById('repControlAlertTitle').textContent = `${d.controlAlertCount} tài khoản AD đã bị disable nhưng vẫn còn giữ license`;
      } else {
        alertBox.classList.add('hidden');
      }

      reportBarChart('chartLicCompany', d.byCompany.map(x => ({ label: x.companyName, value: x.count })), { color: REPORT_COLORS.license });
      reportStatusBar('chartLicExpiry', d.expiryBreakdown.filter(x => x.count > 0).map(x => ({
        label: x.label, value: x.count,
        color: x.label.startsWith('Còn hạn') ? REPORT_COLORS.good : x.label.startsWith('Sắp') ? REPORT_COLORS.warn : x.label.startsWith('Đã hết') ? REPORT_COLORS.crit : REPORT_COLORS.neutral
      })));
      reportGroupedBarChart('chartBudget', d.budgetVsUsage.map(x => ({ label: `${x.softwareName} – ${x.unitName}`, dang_dung: x.currentQuantity, du_tru: x.requestedQuantity })), [
        { key: 'dang_dung', name: 'Đang dùng', color: REPORT_COLORS.license },
        { key: 'du_tru', name: 'Dự trù mới', color: REPORT_COLORS.budget },
      ]);
      reportLineChart('chartSpend', d.spendByRound.map(x => ({ label: x.roundName, value: x.total })), { color: REPORT_COLORS.budget });
      reportGroupedBarChart('chartBudgetCapexOpex', (d.budgetCapexOpexSummary || []).map(x => ({ label: x.capexOpex, ke_hoach: x.planned, thuc_te: x.actual })), [
        { key: 'ke_hoach', name: 'Kế hoạch', color: REPORT_COLORS.license },
        { key: 'thuc_te', name: 'Thực tế', color: REPORT_COLORS.budget },
      ]);
      renderBudgetItemComparisonTable(d.budgetItemComparison || []);
      renderBudgetByCompanyTable(d.budgetByCompany || []);
    }
    function renderBudgetByCompanyTable(rows) {
      const el = document.getElementById('tableBudgetByCompany');
      if (rows.length === 0) { reportEmptyState('tableBudgetByCompany'); return; }
      el.innerHTML = `
        <table class="w-full text-xs border-collapse">
          <thead><tr class="bg-gray-50 text-left"><th class="border p-1.5">Công ty</th><th class="border p-1.5 text-right">Kế hoạch</th><th class="border p-1.5 text-right">Thực tế</th><th class="border p-1.5 text-right">Chênh lệch</th></tr></thead>
          <tbody>
            ${rows.map(r => {
              const diff = r.planned - r.actual;
              return `<tr>
                <td class="border p-1.5">${r.companyId ? escapeHtml(r.companyName) : `<span class="text-gray-400">${escapeHtml(r.companyName)}</span>`}</td>
                <td class="border p-1.5 text-right">${formatMoney(r.planned)}</td>
                <td class="border p-1.5 text-right">${formatMoney(r.actual)}</td>
                <td class="border p-1.5 text-right font-semibold ${diff < 0 ? 'text-red-600' : ''}">${formatMoney(diff)}</td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      `;
    }
    function renderBudgetItemComparisonTable(rows) {
      const el = document.getElementById('tableBudgetItemComparison');
      if (rows.length === 0) { reportEmptyState('tableBudgetItemComparison'); return; }
      el.innerHTML = `
        <table class="w-full text-xs border-collapse">
          <thead><tr class="bg-gray-50 text-left"><th class="border p-1.5">Hạng mục</th><th class="border p-1.5">CAPEX/OPEX</th><th class="border p-1.5">Kỳ</th><th class="border p-1.5 text-right">Kế hoạch</th><th class="border p-1.5 text-right">Thực tế</th><th class="border p-1.5 text-right">Chênh lệch</th></tr></thead>
          <tbody>
            ${rows.map(r => {
              const diff = r.planned - r.actual;
              return `<tr>
                <td class="border p-1.5">${escapeHtml(r.itemLabel)}</td>
                <td class="border p-1.5">${capexOpexBadge(r.capexOpex)}</td>
                <td class="border p-1.5">${escapeHtml(r.roundName)}</td>
                <td class="border p-1.5 text-right">${formatMoney(r.planned)}</td>
                <td class="border p-1.5 text-right">${formatMoney(r.actual)}</td>
                <td class="border p-1.5 text-right font-semibold ${diff < 0 ? 'text-red-600' : ''}">${formatMoney(diff)}</td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      `;
    }

    // --- Báo cáo Ngân sách trong Dashboard — bản tóm tắt gọn (4 ô số liệu +
    // 2 biểu đồ) của đúng năm mới nhất có dữ liệu, dùng lại nguyên
    // /api/budget2/reports (không cần API riêng) — số liệu đầy đủ nhiều
    // năm/lọc chi tiết vẫn ở tab Báo cáo riêng trong module Quản lý Ngân
    // sách (xem goToBudget2FullReport()).
    async function loadBudget2Report() {
      if (!reportsDB.budget2) {
        try { reportsDB.budget2 = await apiFetch('/api/budget2/reports'); }
        catch (err) { showToast(err.message || 'Không thể tải báo cáo ngân sách.', 'danger'); return; }
      }
      await loadBudget2BootstrapData();
      const d = reportsDB.budget2;
      const years = [...new Set((d.total || []).map(r => r.budgetYear).filter(Boolean))].sort((a, b) => a - b);
      const latestYear = years.length ? years[years.length - 1] : new Date().getFullYear();
      document.getElementById('repBudget2YearLabel').textContent = latestYear;

      const totalOfYear = (d.total || []).filter(r => r.budgetYear === latestYear);
      const proposed = totalOfYear.reduce((s, r) => s + Number(r.proposed || 0), 0);
      const approved = totalOfYear.reduce((s, r) => s + Number(r.approved || 0), 0);
      const used = totalOfYear.reduce((s, r) => s + Number(r.used || 0), 0);
      document.getElementById('repBudget2Proposed').textContent = formatMoney(proposed);
      document.getElementById('repBudget2Approved').textContent = formatMoney(approved);
      document.getElementById('repBudget2Used').textContent = formatMoney(used);
      document.getElementById('repBudget2Remaining').textContent = formatMoney(approved - used);

      const byCompanyOfYear = new Map();
      (d.byCompany || []).filter(r => r.budgetYear === latestYear).forEach(r => {
        const key = r.groupKey ?? 'null';
        if (!byCompanyOfYear.has(key)) byCompanyOfYear.set(key, { label: budget2CompanyName(r.groupKey) || '(Chưa gán công ty)', approved: 0, used: 0 });
        const agg = byCompanyOfYear.get(key);
        agg.approved += Number(r.approved || 0);
        agg.used += Number(r.used || 0);
      });
      const companyData = [...byCompanyOfYear.values()].filter(x => x.approved > 0 || x.used > 0).sort((a, b) => b.approved - a.approved).slice(0, 6);
      reportGroupedBarChart('chartBudget2Company', companyData.map(x => ({ label: x.label, phe_duyet: x.approved, su_dung: x.used })), [
        { key: 'phe_duyet', name: 'Phê duyệt', color: REPORT_COLORS.license },
        { key: 'su_dung', name: 'Sử dụng', color: REPORT_COLORS.budget },
      ]);

      const byYearMap = new Map();
      (d.total || []).forEach(r => {
        if (!r.budgetYear) return;
        if (!byYearMap.has(r.budgetYear)) byYearMap.set(r.budgetYear, { proposed: 0, approved: 0, used: 0 });
        const agg = byYearMap.get(r.budgetYear);
        agg.proposed += Number(r.proposed || 0);
        agg.approved += Number(r.approved || 0);
        agg.used += Number(r.used || 0);
      });
      const byYearData = [...byYearMap.entries()].sort((a, b) => a[0] - b[0]).map(([y, v]) => ({ label: String(y), de_xuat: v.proposed, phe_duyet: v.approved, su_dung: v.used }));
      reportGroupedBarChart('chartBudget2ByYear', byYearData, [
        { key: 'de_xuat', name: 'Đề xuất', color: '#7c3aed' },
        { key: 'phe_duyet', name: 'Phê duyệt', color: REPORT_COLORS.license },
        { key: 'su_dung', name: 'Sử dụng', color: REPORT_COLORS.budget },
      ]);
    }

    function reportNiceMax(v) {
      const mag = Math.pow(10, Math.floor(Math.log10(Math.max(v, 1))));
      const norm = v / mag;
      const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
      return step * mag;
    }
    function reportEmptyState(elId) {
      document.getElementById(elId).innerHTML = `<div class="text-center text-gray-400 text-xs py-10">Chưa có dữ liệu.</div>`;
    }

    // Biểu đồ cột đơn giản, 1 chuỗi số liệu.
    function reportBarChart(elId, data, opts) {
      opts = opts || {};
      if (!data || data.length === 0) return reportEmptyState(elId);
      const color = opts.color || REPORT_COLORS.doc;
      const unit = opts.unit || '';
      const w = 460, h = 220, padL = 34, padB = 30, padT = 10, padR = 10;
      const innerW = w - padL - padR, innerH = h - padT - padB;
      const max = reportNiceMax(Math.max(...data.map(d => d.value)) * 1.15 || 1);
      const bw = Math.min(28, innerW / data.length - 14);
      const step = innerW / data.length;
      let gridSvg = '';
      for (let i = 0; i <= 4; i++) {
        const y = padT + innerH - (innerH * i / 4);
        gridSvg += `<line x1="${padL}" x2="${w - padR}" y1="${y}" y2="${y}" stroke="#e7e5e0" stroke-width="1"/>`;
        gridSvg += `<text x="${padL - 8}" y="${y + 3}" font-size="10" fill="#9ca3af" text-anchor="end">${Math.round(max * i / 4).toLocaleString('vi-VN')}</text>`;
      }
      let bars = '';
      data.forEach((d, i) => {
        const bh = (d.value / max) * innerH;
        const x = padL + step * i + (step - bw) / 2;
        const y = padT + innerH - bh;
        bars += `
          <rect x="${x}" y="${y}" width="${bw}" height="${bh}" rx="4" ry="4" fill="${color}"><title>${escapeHtml(String(d.label))}: ${d.value.toLocaleString('vi-VN')}${unit}</title></rect>
          <text x="${x + bw / 2}" y="${padT + innerH + 16}" font-size="10.5" fill="#6b7280" text-anchor="middle">${escapeHtml(String(d.label)).slice(0, 12)}</text>
          <text x="${x + bw / 2}" y="${y - 6}" font-size="10.5" font-weight="700" fill="#374151" text-anchor="middle">${d.value}</text>
        `;
      });
      document.getElementById(elId).innerHTML = `<svg viewBox="0 0 ${w} ${h}" width="100%" style="max-width:${w}px" height="${h}">${gridSvg}${bars}</svg>`;
    }

    // Biểu đồ cột 2 chuỗi (nhóm cạnh nhau), có chú giải.
    function reportGroupedBarChart(elId, data, series) {
      if (!data || data.length === 0) return reportEmptyState(elId);
      const w = 460, h = 230, padL = 34, padB = 30, padT = 10, padR = 10;
      const innerW = w - padL - padR, innerH = h - padT - padB;
      const max = reportNiceMax(Math.max(...data.flatMap(d => series.map(s => d[s.key] || 0))) * 1.15 || 1);
      const groupW = innerW / data.length;
      const barW = Math.min(18, (groupW - 16) / series.length);
      let gridSvg = '';
      for (let i = 0; i <= 4; i++) {
        const y = padT + innerH - (innerH * i / 4);
        gridSvg += `<line x1="${padL}" x2="${w - padR}" y1="${y}" y2="${y}" stroke="#e7e5e0" stroke-width="1"/>`;
        gridSvg += `<text x="${padL - 8}" y="${y + 3}" font-size="10" fill="#9ca3af" text-anchor="end">${Math.round(max * i / 4).toLocaleString('vi-VN')}</text>`;
      }
      let bars = '';
      data.forEach((d, i) => {
        const groupX = padL + groupW * i + (groupW - barW * series.length - 2) / 2;
        series.forEach((s, si) => {
          const val = d[s.key] || 0;
          const bh = (val / max) * innerH;
          const x = groupX + si * (barW + 2);
          const y = padT + innerH - bh;
          bars += `<rect x="${x}" y="${y}" width="${barW}" height="${bh}" rx="3" ry="3" fill="${s.color}"><title>${escapeHtml(String(d.label))} — ${s.name}: ${val.toLocaleString('vi-VN')}</title></rect>`;
        });
        bars += `<text x="${groupX + (barW * series.length) / 2}" y="${padT + innerH + 16}" font-size="10.5" fill="#6b7280" text-anchor="middle">${escapeHtml(String(d.label)).slice(0, 16)}</text>`;
      });
      const legend = series.map(s => `<span class="inline-flex items-center gap-1.5 text-xs font-semibold text-gray-600 mr-4"><span class="inline-block w-2.5 h-2.5 rounded-sm" style="background:${s.color}"></span>${s.name}</span>`).join('');
      document.getElementById(elId).innerHTML = `<svg viewBox="0 0 ${w} ${h}" width="100%" style="max-width:${w}px" height="${h}">${gridSvg}${bars}</svg><div class="mt-2">${legend}</div>`;
    }

    // Thanh ngang gộp theo trạng thái (part-to-whole), có chú giải kèm số liệu.
    function reportStatusBar(elId, segments) {
      segments = (segments || []).filter(s => s.value > 0);
      if (segments.length === 0) return reportEmptyState(elId);
      const total = segments.reduce((s, x) => s + x.value, 0);
      const w = 460, h = 46, gap = 2;
      let x = 0, rects = '';
      segments.forEach(seg => {
        const segW = (seg.value / total) * w;
        const drawW = Math.max(segW - gap, 0);
        rects += `<rect x="${x}" y="0" width="${drawW}" height="${h}" rx="4" ry="4" fill="${seg.color}"><title>${escapeHtml(seg.label)}: ${seg.value} (${Math.round(seg.value / total * 100)}%)</title></rect>`;
        x += segW;
      });
      const legend = segments.map(s => `<span class="inline-flex items-center gap-1.5 text-xs font-semibold text-gray-600 mr-4"><span class="inline-block w-2.5 h-2.5 rounded-sm" style="background:${s.color}"></span>${escapeHtml(s.label)} — ${s.value} (${Math.round(s.value / total * 100)}%)</span>`).join('');
      document.getElementById(elId).innerHTML = `<svg viewBox="0 0 ${w} ${h}" width="100%" style="max-width:${w}px" height="${h}">${rects}</svg><div class="mt-2 flex flex-wrap">${legend}</div>`;
    }

    // Biểu đồ đường (xu hướng), 1 chuỗi số liệu tiền tệ.
    function reportLineChart(elId, data, opts) {
      opts = opts || {};
      if (!data || data.length === 0) return reportEmptyState(elId);
      const color = opts.color || REPORT_COLORS.budget;
      const w = 460, h = 220, padL = 46, padB = 30, padT = 14, padR = 14;
      const innerW = w - padL - padR, innerH = h - padT - padB;
      const max = reportNiceMax(Math.max(...data.map(d => d.value)) * 1.15 || 1);
      const step = data.length > 1 ? innerW / (data.length - 1) : 0;
      let gridSvg = '';
      for (let i = 0; i <= 4; i++) {
        const y = padT + innerH - (innerH * i / 4);
        gridSvg += `<line x1="${padL}" x2="${w - padR}" y1="${y}" y2="${y}" stroke="#e7e5e0" stroke-width="1"/>`;
        gridSvg += `<text x="${padL - 8}" y="${y + 3}" font-size="10" fill="#9ca3af" text-anchor="end">${(max * i / 4 / 1000000).toFixed(0)}tr</text>`;
      }
      const pts = data.map((d, i) => [padL + step * i, padT + innerH - (d.value / max) * innerH]);
      const path = pts.map((p, i) => (i === 0 ? 'M' : 'L') + p[0] + ' ' + p[1]).join(' ');
      const areaPath = path + ` L ${pts[pts.length - 1][0]} ${padT + innerH} L ${pts[0][0]} ${padT + innerH} Z`;
      let dots = '';
      data.forEach((d, i) => {
        const [x, y] = pts[i];
        dots += `
          <circle cx="${x}" cy="${y}" r="4" fill="${color}" stroke="#fff" stroke-width="2"><title>${escapeHtml(String(d.label))}: ${d.value.toLocaleString('vi-VN')} đ</title></circle>
          <text x="${x}" y="${padT + innerH + 16}" font-size="10.5" fill="#6b7280" text-anchor="middle">${escapeHtml(String(d.label))}</text>
        `;
      });
      document.getElementById(elId).innerHTML = `
        <svg viewBox="0 0 ${w} ${h}" width="100%" style="max-width:${w}px" height="${h}">
          ${gridSvg}
          <path d="${areaPath}" fill="${color}" opacity="0.1"/>
          <path d="${path}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
          ${dots}
        </svg>
      `;
    }

    // ============================================================
    // BÁO CÁO MODULE BẢN QUYỀN — 11 khối độc lập, hiển thị dạng TAB (xem
    // switchLicenseReportTab) để trang không bị cuộn dài: Người dùng, Kỳ đăng
    // ký/mua, Vừa cấp, Sắp hết hạn, Tình trạng cấp phép, Danh mục Phần mềm,
    // Lịch sử phát hành, Lịch sử thu hồi, Đăng ký mua (toàn bộ kỳ), Tổng hợp
    // theo Kỳ, Phần mềm theo Đơn vị. 1 endpoint GET duy nhất /api/license/reports
    // trả đủ dữ liệu cho 10 khối đầu theo bộ lọc hiện tại — chỉ đọc, không
    // thao tác ghi nào ở đây nên không cần chặn theo VIEWER_BLOCKED_ACTIONS.
    // Riêng khối 11 tính HOÀN TOÀN từ licenseDB đã tải sẵn (không gọi thêm
    // server), xem renderSoftwareDetailReport().
    // ============================================================
    const licRepFilterState = {
      companyId: '', softwareId: '', purchaseRoundId: '', budgetRoundId: '', recentPeriod: 'week', expiryMonths: 1,
      issuanceFromDate: '', issuanceToDate: '', revokeFromDate: '', revokeToDate: '', revokeType: '', regAllRoundId: '', regAllStatus: '',
      swDetailSoftwareId: '', swDetailCompanyId: ''
    };
    let licRepData = null;
    // Tab báo cáo đang xem (1-11) — giữ nguyên qua mỗi lần tải lại dữ liệu
    // (đổi bộ lọc...) để không bị nhảy về báo cáo 1 mỗi lần người dùng thao tác.
    let licRepActiveTab = 1;
    function switchLicenseReportTab(n) {
      licRepActiveTab = Number(n);
      for (let i = 1; i <= 11; i++) {
        document.getElementById('licRepPanel' + i).classList.toggle('hidden', i !== licRepActiveTab);
        document.getElementById('btnLicRepTab' + i).classList.toggle('active', i === licRepActiveTab);
      }
    }

    function populateLicenseReportFilterSelects() {
      document.getElementById('licRepFilterCompany').innerHTML = '<option value="">-- Tất cả công ty --</option>' +
        licenseDB.companies.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
      document.getElementById('licRepFilterCompany').value = licRepFilterState.companyId;
      document.getElementById('licRepFilterSoftware').innerHTML = '<option value="">-- Tất cả phần mềm --</option>' +
        licenseDB.softwareCatalog.map(s => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join('');
      document.getElementById('licRepFilterSoftware').value = licRepFilterState.softwareId;
      const purchaseRoundsSorted = [...licenseDB.purchaseRounds].sort((a, b) => b.id - a.id);
      const budgetRoundsSorted = [...licenseDB.budgetRounds].sort((a, b) => b.id - a.id);
      document.getElementById('licRepPurchaseRoundSelect').innerHTML = purchaseRoundsSorted.length
        ? purchaseRoundsSorted.map(r => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join('')
        : '<option value="">-- Chưa có kỳ mua nào --</option>';
      document.getElementById('licRepBudgetRoundSelect').innerHTML = budgetRoundsSorted.length
        ? budgetRoundsSorted.map(r => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join('')
        : '<option value="">-- Chưa có kỳ ngân sách nào --</option>';
      if (!licRepFilterState.purchaseRoundId && purchaseRoundsSorted[0]) licRepFilterState.purchaseRoundId = String(purchaseRoundsSorted[0].id);
      if (!licRepFilterState.budgetRoundId && budgetRoundsSorted[0]) licRepFilterState.budgetRoundId = String(budgetRoundsSorted[0].id);
      document.getElementById('licRepPurchaseRoundSelect').value = licRepFilterState.purchaseRoundId;
      document.getElementById('licRepBudgetRoundSelect').value = licRepFilterState.budgetRoundId;
      document.getElementById('licRepRegAllRoundSelect').innerHTML = '<option value="">-- Tất cả kỳ mua --</option>' +
        purchaseRoundsSorted.map(r => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join('');
      document.getElementById('licRepRegAllRoundSelect').value = licRepFilterState.regAllRoundId;
      document.getElementById('licRepSwFilterSoftware').innerHTML = '<option value="">-- Tất cả --</option>' +
        licenseDB.softwareCatalog.map(s => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join('');
      document.getElementById('licRepSwFilterSoftware').value = licRepFilterState.swDetailSoftwareId;
      document.getElementById('licRepSwFilterCompany').innerHTML = '<option value="">-- Tất cả --</option>' +
        licenseDB.companies.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
      document.getElementById('licRepSwFilterCompany').value = licRepFilterState.swDetailCompanyId;
    }

    function onLicenseSoftwareDetailFilterChange() {
      licRepFilterState.swDetailSoftwareId = document.getElementById('licRepSwFilterSoftware').value;
      licRepFilterState.swDetailCompanyId = document.getElementById('licRepSwFilterCompany').value;
      renderSoftwareDetailReport();
    }

    // --- Báo cáo 11: Phần mềm theo Đơn vị — tính HOÀN TOÀN từ licenseDB đã
    // tải sẵn (không gọi thêm server, giống cách tính cột "Đơn vị" ở tab Phát
    // hành license). Đếm theo LƯỢT GÁN (1 mã dùng chung cho N người tính N
    // lần, giống quy ước đã dùng ở Báo cáo 1 "Người dùng bản quyền"), mã chưa
    // gán cho ai tính 1 lần vào nhóm "(Chưa gán)" của đúng công ty đó.
    let licRepSwDetailRows = [];
    function buildSoftwareDetailRows() {
      const softwareFilter = licRepFilterState.swDetailSoftwareId ? Number(licRepFilterState.swDetailSoftwareId) : null;
      const companyFilter = licRepFilterState.swDetailCompanyId ? Number(licRepFilterState.swDetailCompanyId) : null;
      const groups = new Map();
      const bump = (key, meta) => {
        if (!groups.has(key)) groups.set(key, { ...meta, qty: 0 });
        groups.get(key).qty++;
      };
      licenseDB.licenseCodes.forEach(code => {
        if (softwareFilter && code.softwareId !== softwareFilter) return;
        if (companyFilter && code.companyId !== companyFilter) return;
        const company = licenseDB.companies.find(c => c.id === code.companyId);
        const software = licenseDB.softwareCatalog.find(s => s.id === code.softwareId);
        const batch = licenseDB.licenseBatches.find(b => b.id === code.batchId);
        const companyName = company ? company.name : '—';
        const softwareName = software ? software.name : '—';
        const issuedDate = batch ? batch.issuedDate : null;
        const assignments = licenseDB.licenseCodeAssignments.filter(a => a.codeId === code.id);
        if (assignments.length === 0) {
          const key = ['u', code.companyId, '(Chưa gán)', code.softwareId, issuedDate, code.expiryDate].join('|');
          bump(key, { companyName, orgUnitLabel: '(Chưa gán)', orgUnitMuted: true, softwareName, issuedDate, expiryDate: code.expiryDate });
          return;
        }
        assignments.forEach(a => {
          const emp = licenseDB.employees.find(e => e.id === a.employeeId);
          const orgUnitLabel = emp && emp.orgUnitId ? orgUnitPath(emp.orgUnitId) : '(Chưa phân đơn vị)';
          const key = ['a', code.companyId, orgUnitLabel, code.softwareId, issuedDate, code.expiryDate].join('|');
          bump(key, { companyName, orgUnitLabel, orgUnitMuted: false, softwareName, issuedDate, expiryDate: code.expiryDate });
        });
      });
      return [...groups.values()].sort((x, y) =>
        x.companyName.localeCompare(y.companyName) || x.orgUnitLabel.localeCompare(y.orgUnitLabel) ||
        x.softwareName.localeCompare(y.softwareName) || String(x.issuedDate).localeCompare(String(y.issuedDate)));
    }
    function renderSoftwareDetailReport() {
      licRepSwDetailRows = buildSoftwareDetailRows();
      const total = licRepSwDetailRows.reduce((s, r) => s + r.qty, 0);
      document.getElementById('licRepSwTotalCnt').textContent = total.toLocaleString('vi-VN');
      document.getElementById('licRepSwDetailTableBody').innerHTML = licRepSwDetailRows.length
        ? licRepSwDetailRows.map((r, i) => `<tr><td class="border p-2">${i + 1}</td><td class="border p-2">${escapeHtml(r.companyName)}</td><td class="border p-2${r.orgUnitMuted ? ' text-gray-400' : ''}">${escapeHtml(r.orgUnitLabel)}</td><td class="border p-2">${escapeHtml(r.softwareName)}</td><td class="border p-2 text-center font-semibold">${r.qty}</td><td class="border p-2 text-center">${r.issuedDate ? escapeHtml(fmtDateVN(r.issuedDate)) : '<span class="text-gray-400">—</span>'}</td><td class="border p-2 text-center">${expiryLabel(r.expiryDate)}</td></tr>`).join('')
        : '<tr><td colspan="7" class="text-center p-3 text-gray-400 italic">Không có dữ liệu khớp bộ lọc.</td></tr>';
    }
    function exportSoftwareDetailReportXlsx() {
      if (!licRepSwDetailRows.length) return showToast('Không có dữ liệu để xuất.', 'warning');
      downloadXlsxFile(`BaoCao_PhanMemTheoDonVi_${new Date().toISOString().slice(0, 10)}.xlsx`,
        ['STT', 'Công ty', 'Đơn vị', 'Phần mềm', 'Số lượng', 'Ngày mua', 'Thời hạn'],
        licRepSwDetailRows.map((r, i) => [i + 1, r.companyName, r.orgUnitLabel, r.softwareName, r.qty, r.issuedDate || '', r.expiryDate || 'Vĩnh viễn']));
    }

    function onLicenseReportFilterChange() {
      licRepFilterState.companyId = document.getElementById('licRepFilterCompany').value;
      licRepFilterState.softwareId = document.getElementById('licRepFilterSoftware').value;
      licRepFilterState.purchaseRoundId = document.getElementById('licRepPurchaseRoundSelect').value;
      licRepFilterState.budgetRoundId = document.getElementById('licRepBudgetRoundSelect').value;
      licRepFilterState.issuanceFromDate = document.getElementById('licRepIssuanceFromDate').value;
      licRepFilterState.issuanceToDate = document.getElementById('licRepIssuanceToDate').value;
      licRepFilterState.revokeFromDate = document.getElementById('licRepRevokeFromDate').value;
      licRepFilterState.revokeToDate = document.getElementById('licRepRevokeToDate').value;
      licRepFilterState.revokeType = document.getElementById('licRepRevokeTypeSelect').value;
      licRepFilterState.regAllRoundId = document.getElementById('licRepRegAllRoundSelect').value;
      licRepFilterState.regAllStatus = document.getElementById('licRepRegAllStatusSelect').value;
      loadAndRenderLicenseReports();
    }
    function onLicenseReportRecentPeriodChange(period) {
      licRepFilterState.recentPeriod = period;
      loadAndRenderLicenseReports();
    }
    function onLicenseReportExpiryMonthsChange(months) {
      licRepFilterState.expiryMonths = months;
      loadAndRenderLicenseReports();
    }
    function updateLicenseReportActiveButtons() {
      const periodBtnIds = { day: 'btnLicRepRecentDay', week: 'btnLicRepRecentWeek', month: 'btnLicRepRecentMonth' };
      Object.keys(periodBtnIds).forEach(p => document.getElementById(periodBtnIds[p]).classList.toggle('active', licRepFilterState.recentPeriod === p));
      [1, 2, 3].forEach(m => document.getElementById('btnLicRepExpiry' + m).classList.toggle('active', Number(licRepFilterState.expiryMonths) === m));
    }

    async function loadAndRenderLicenseReports() {
      const params = new URLSearchParams();
      if (licRepFilterState.companyId) params.set('companyId', licRepFilterState.companyId);
      if (licRepFilterState.softwareId) params.set('softwareId', licRepFilterState.softwareId);
      if (licRepFilterState.purchaseRoundId) params.set('purchaseRoundId', licRepFilterState.purchaseRoundId);
      if (licRepFilterState.budgetRoundId) params.set('budgetRoundId', licRepFilterState.budgetRoundId);
      params.set('recentPeriod', licRepFilterState.recentPeriod);
      params.set('expiryMonths', licRepFilterState.expiryMonths);
      if (licRepFilterState.issuanceFromDate) params.set('issuanceFromDate', licRepFilterState.issuanceFromDate);
      if (licRepFilterState.issuanceToDate) params.set('issuanceToDate', licRepFilterState.issuanceToDate);
      if (licRepFilterState.revokeFromDate) params.set('revokeFromDate', licRepFilterState.revokeFromDate);
      if (licRepFilterState.revokeToDate) params.set('revokeToDate', licRepFilterState.revokeToDate);
      if (licRepFilterState.revokeType) params.set('revokeType', licRepFilterState.revokeType);
      if (licRepFilterState.regAllRoundId) params.set('regAllRoundId', licRepFilterState.regAllRoundId);
      if (licRepFilterState.regAllStatus) params.set('regAllStatus', licRepFilterState.regAllStatus);
      try {
        licRepData = await apiFetch(`/api/license/reports?${params.toString()}`);
      } catch (err) {
        showToast(err.message, 'danger');
        return;
      }
      if (!licRepFilterState.purchaseRoundId && licRepData.rounds.purchaseRoundId) {
        licRepFilterState.purchaseRoundId = String(licRepData.rounds.purchaseRoundId);
        document.getElementById('licRepPurchaseRoundSelect').value = licRepFilterState.purchaseRoundId;
      }
      if (!licRepFilterState.budgetRoundId && licRepData.rounds.budgetRoundId) {
        licRepFilterState.budgetRoundId = String(licRepData.rounds.budgetRoundId);
        document.getElementById('licRepBudgetRoundSelect').value = licRepFilterState.budgetRoundId;
      }
      renderLicenseUsageReport(licRepData.usage);
      renderLicenseRoundsReport(licRepData.rounds);
      renderLicenseRecentReport(licRepData.recent);
      renderLicenseExpiryReport(licRepData.expiry);
      renderLicenseUsageStatusReport(licRepData.usageStatus);
      renderSoftwareOverviewReport(licRepData.softwareOverview);
      renderIssuanceHistoryReport(licRepData.issuanceHistory);
      renderRevocationHistoryReport(licRepData.revocationHistory);
      renderPurchaseRegistrationsAllReport(licRepData.purchaseRegistrationsAll);
      renderRoundsSummaryReport(licRepData.roundsSummary);
      updateLicenseReportActiveButtons();
      switchLicenseReportTab(licRepActiveTab);
    }

    // --- Báo cáo 1: Người dùng bản quyền theo Công ty/Khối/Phòng/Ban ---
    function renderLicenseUsageReport(usage) {
      document.getElementById('licRepUsageTotalCnt').textContent = (usage.total.cnt || 0).toLocaleString('vi-VN');
      document.getElementById('licRepUsageTotalUsers').textContent = (usage.total.userCnt || 0).toLocaleString('vi-VN');
      const drillDown = !!licRepFilterState.companyId && usage.byOrgUnit.length > 0;
      const rows = drillDown ? usage.byOrgUnit : usage.byCompany;
      const labelKey = drillDown ? 'orgUnitName' : 'companyName';
      const headerLabel = drillDown ? 'Khối/Phòng/Ban' : 'Công ty';
      reportBarChart('licRepUsageChart', rows.map(r => ({ label: r[labelKey], value: r.cnt })), { color: REPORT_COLORS.license, unit: ' mã' });
      document.querySelector('#licRepUsageTableBody').parentElement.querySelector('thead th').textContent = headerLabel;
      document.getElementById('licRepUsageTableBody').innerHTML = rows.length
        ? rows.map(r => `<tr><td class="border p-2">${escapeHtml(r[labelKey])}</td><td class="border p-2 text-center">${r.cnt}</td><td class="border p-2 text-center">${r.userCnt}</td></tr>`).join('')
        : '<tr><td colspan="3" class="text-center p-3 text-gray-400 italic">Chưa có dữ liệu.</td></tr>';
      document.getElementById('licRepUsageSoftwareTableBody').innerHTML = usage.bySoftware.length
        ? usage.bySoftware.map(r => `<tr><td class="border p-2">${escapeHtml(r.softwareName)}</td><td class="border p-2 text-center">${r.cnt}</td><td class="border p-2 text-center">${r.userCnt}</td></tr>`).join('')
        : '<tr><td colspan="3" class="text-center p-3 text-gray-400 italic">Chưa có dữ liệu.</td></tr>';
    }
    function exportLicenseUsageReportXlsx() {
      if (!licRepData) return showToast('Chưa có dữ liệu để xuất.', 'warning');
      const drillDown = !!licRepFilterState.companyId && licRepData.usage.byOrgUnit.length > 0;
      const rows = drillDown ? licRepData.usage.byOrgUnit : licRepData.usage.byCompany;
      const labelKey = drillDown ? 'orgUnitName' : 'companyName';
      const sheets = [
        { name: drillDown ? 'Theo Khối-Phòng-Ban' : 'Theo Công ty', header: [drillDown ? 'Khối/Phòng/Ban' : 'Công ty', 'Số mã đang dùng', 'Số người dùng'], rows: rows.map(r => [r[labelKey], r.cnt, r.userCnt]) },
        { name: 'Theo Phần mềm', header: ['Phần mềm', 'Số mã đang dùng', 'Số người dùng'], rows: licRepData.usage.bySoftware.map(r => [r.softwareName, r.cnt, r.userCnt]) }
      ];
      downloadMultiSheetXlsxFile(`BaoCao_NguoiDungBanQuyen_${new Date().toISOString().slice(0, 10)}.xlsx`, sheets);
    }

    // --- Báo cáo 2: Kỳ đăng ký & Kỳ mua bản quyền ---
    function renderLicenseRoundsReport(rounds) {
      reportGroupedBarChart('licRepPurchaseChart', rounds.purchaseByCompany.map(r => ({ label: r.companyName, current: Number(r.currentQuantity) || 0, requested: Number(r.requestedQuantity) || 0 })),
        [{ key: 'current', name: 'Hiện có', color: REPORT_COLORS.neutral }, { key: 'requested', name: 'Đăng ký', color: REPORT_COLORS.license }]);
      document.getElementById('licRepPurchaseTableBody').innerHTML = rounds.purchaseByCompany.length
        ? rounds.purchaseByCompany.map(r => `<tr><td class="border p-2">${escapeHtml(r.companyName)}</td><td class="border p-2 text-center">${r.currentQuantity}</td><td class="border p-2 text-center">${r.requestedQuantity}</td><td class="border p-2 text-right">${formatMoney(r.totalAmount)}</td></tr>`).join('')
        : '<tr><td colspan="4" class="text-center p-3 text-gray-400 italic">Chưa có dữ liệu.</td></tr>';
      reportGroupedBarChart('licRepBudgetChart', rounds.budgetRegByOrgUnit.map(r => ({ label: r.orgUnitName, current: Number(r.currentQuantity) || 0, requested: Number(r.requestedQuantity) || 0 })),
        [{ key: 'current', name: 'Hiện có', color: REPORT_COLORS.neutral }, { key: 'requested', name: 'Đăng ký', color: REPORT_COLORS.budget }]);
      document.getElementById('licRepBudgetTableBody').innerHTML = rounds.budgetRegByOrgUnit.length
        ? rounds.budgetRegByOrgUnit.map(r => `<tr><td class="border p-2">${escapeHtml(r.orgUnitName)}</td><td class="border p-2">${escapeHtml(r.companyName)}</td><td class="border p-2 text-center">${r.currentQuantity}</td><td class="border p-2 text-center">${r.requestedQuantity}</td><td class="border p-2 text-right">${formatMoney(r.totalAmount)}</td></tr>`).join('')
        : '<tr><td colspan="5" class="text-center p-3 text-gray-400 italic">Chưa có dữ liệu.</td></tr>';
    }
    function exportLicenseRoundsReportXlsx() {
      if (!licRepData) return showToast('Chưa có dữ liệu để xuất.', 'warning');
      const sheets = [
        { name: 'Kỳ mua theo Công ty', header: ['Công ty', 'Hiện có', 'Đăng ký', 'Thành tiền'], rows: licRepData.rounds.purchaseByCompany.map(r => [r.companyName, r.currentQuantity, r.requestedQuantity, r.totalAmount]) },
        { name: 'Kỳ ngân sách theo Đơn vị', header: ['Khối/Phòng/Ban', 'Công ty', 'Hiện có', 'Đăng ký', 'Thành tiền'], rows: licRepData.rounds.budgetRegByOrgUnit.map(r => [r.orgUnitName, r.companyName, r.currentQuantity, r.requestedQuantity, r.totalAmount]) }
      ];
      downloadMultiSheetXlsxFile(`BaoCao_KyDangKy_KyMua_${new Date().toISOString().slice(0, 10)}.xlsx`, sheets);
    }

    // --- Báo cáo 3: Bản quyền vừa được cấp (ngày/tuần/tháng) ---
    function renderLicenseRecentReport(recent) {
      reportBarChart('licRepRecentChart', recent.trend.map(t => ({ label: t.date.slice(5), value: t.cnt })), { color: REPORT_COLORS.license, unit: ' mã' });
      document.getElementById('licRepRecentTableBody').innerHTML = recent.assignments.length
        ? recent.assignments.map(r => `<tr><td class="border p-2 text-center">${escapeHtml(fmtDateVN(r.assignedAt))}</td><td class="border p-2">${escapeHtml(r.employeeName)}</td><td class="border p-2">${escapeHtml(r.companyName)}</td><td class="border p-2">${escapeHtml(r.softwareName)}</td><td class="border p-2 font-mono">${escapeHtml(r.licenseCode)}</td></tr>`).join('')
        : '<tr><td colspan="5" class="text-center p-3 text-gray-400 italic">Không có bản quyền nào được cấp trong khoảng thời gian này.</td></tr>';
    }
    function exportLicenseRecentReportXlsx() {
      if (!licRepData) return showToast('Chưa có dữ liệu để xuất.', 'warning');
      const periodLabel = { day: 'TrongNgay', week: 'TrongTuan', month: 'TrongThang' }[licRepData.recent.period];
      downloadXlsxFile(`BaoCao_BanQuyenVuaCap_${periodLabel}_${new Date().toISOString().slice(0, 10)}.xlsx`,
        ['Ngày cấp', 'Nhân viên', 'Công ty', 'Phần mềm', 'Mã license'],
        licRepData.recent.assignments.map(r => [r.assignedAt, r.employeeName, r.companyName, r.softwareName, r.licenseCode]));
    }

    // --- Báo cáo 4: Bản quyền sắp hết hạn (1/2/3 tháng) ---
    function renderLicenseExpiryReport(expiry) {
      const s = expiry.summary || {};
      reportStatusBar('licRepExpiryStatusBar', [
        { label: 'Còn hạn', value: Number(s.validCnt) || 0, color: REPORT_COLORS.good },
        { label: `Sắp hết hạn (trong ${expiry.months} tháng)`, value: Number(s.expiringSoonCnt) || 0, color: REPORT_COLORS.warn },
        { label: 'Đã hết hạn', value: Number(s.expiredCnt) || 0, color: REPORT_COLORS.crit },
        { label: 'Vĩnh viễn', value: Number(s.perpetualCnt) || 0, color: REPORT_COLORS.neutral }
      ]);
      document.getElementById('licRepExpiryTableBody').innerHTML = expiry.rows.length
        ? expiry.rows.map(r => `<tr><td class="border p-2 font-mono">${escapeHtml(r.licenseCode)}</td><td class="border p-2">${escapeHtml(r.companyName)}</td><td class="border p-2">${escapeHtml(r.softwareName)}</td><td class="border p-2 text-center">${escapeHtml(fmtDateVN(r.expiryDate))}</td><td class="border p-2">${escapeHtml(r.assignedTo || '—')}</td></tr>`).join('')
        : '<tr><td colspan="5" class="text-center p-3 text-gray-400 italic">Không có mã nào sắp hết hạn trong khoảng đã chọn.</td></tr>';
    }
    function exportLicenseExpiryReportXlsx() {
      if (!licRepData) return showToast('Chưa có dữ liệu để xuất.', 'warning');
      downloadXlsxFile(`BaoCao_BanQuyenSapHetHan_${licRepData.expiry.months}Thang_${new Date().toISOString().slice(0, 10)}.xlsx`,
        ['Mã license', 'Công ty', 'Phần mềm', 'Ngày hết hạn', 'Người giữ'],
        licRepData.expiry.rows.map(r => [r.licenseCode, r.companyName, r.softwareName, r.expiryDate, r.assignedTo || '']));
    }

    // --- Báo cáo 5: Tình trạng cấp phép theo Phần mềm — Tổng đã cấp / Đang
    // sử dụng (đã gán >=1 người) / Chưa sử dụng (còn trống), kèm danh sách cụ
    // thể các mã chưa sử dụng để Admin xem xét thu hồi/gán tiếp.
    function renderLicenseUsageStatusReport(usageStatus) {
      const t = usageStatus.total || {};
      reportStatusBar('licRepUsageStatusBar', [
        { label: 'Đang sử dụng', value: Number(t.usedCodes) || 0, color: REPORT_COLORS.good },
        { label: 'Chưa sử dụng', value: Number(t.unusedCodes) || 0, color: REPORT_COLORS.neutral }
      ]);
      const totalCodes = Number(t.totalCodes) || 0;
      const usedPct = totalCodes ? Math.round((Number(t.usedCodes) || 0) * 1000 / totalCodes) / 10 : 0;
      document.getElementById('licRepUsageStatusTotalCnt').textContent = totalCodes.toLocaleString('vi-VN');
      document.getElementById('licRepUsageStatusUsedCnt').textContent = (Number(t.usedCodes) || 0).toLocaleString('vi-VN');
      document.getElementById('licRepUsageStatusUnusedCnt').textContent = (Number(t.unusedCodes) || 0).toLocaleString('vi-VN');
      document.getElementById('licRepUsageStatusPct').textContent = usedPct.toLocaleString('vi-VN') + '%';
      document.getElementById('licRepUsageStatusTableBody').innerHTML = usageStatus.bySoftware.length
        ? usageStatus.bySoftware.map(r => {
            const pct = r.totalCodes ? Math.round((Number(r.usedCodes) || 0) * 1000 / r.totalCodes) / 10 : 0;
            return `<tr><td class="border p-2">${escapeHtml(r.softwareName)}</td><td class="border p-2">${escapeHtml(r.companyName)}</td><td class="border p-2 text-center">${r.totalCodes}</td><td class="border p-2 text-center text-teal-700 font-semibold">${r.usedCodes}</td><td class="border p-2 text-center ${Number(r.unusedCodes) > 0 ? 'text-amber-600 font-semibold' : ''}">${r.unusedCodes}</td><td class="border p-2 text-center">${pct.toLocaleString('vi-VN')}%</td></tr>`;
          }).join('')
        : '<tr><td colspan="6" class="text-center p-3 text-gray-400 italic">Chưa có dữ liệu.</td></tr>';
      document.getElementById('licRepUnusedTableBody').innerHTML = usageStatus.unusedCodes.length
        ? usageStatus.unusedCodes.map(r => `<tr><td class="border p-2 font-mono">${escapeHtml(r.licenseCode)}</td><td class="border p-2">${escapeHtml(r.companyName)}</td><td class="border p-2">${escapeHtml(r.softwareName)}</td><td class="border p-2 text-center">${escapeHtml(fmtDateVN(r.issuedDate))}</td><td class="border p-2 text-center">${r.expiryDate ? escapeHtml(fmtDateVN(r.expiryDate)) : 'Vĩnh viễn'}</td></tr>`).join('')
        : '<tr><td colspan="5" class="text-center p-3 text-gray-400 italic">Không có mã nào đang để trống — toàn bộ đã được gán sử dụng.</td></tr>';
    }
    function exportLicenseUsageStatusReportXlsx() {
      if (!licRepData) return showToast('Chưa có dữ liệu để xuất.', 'warning');
      const sheets = [
        { name: 'Theo Phần mềm', header: ['Phần mềm', 'Công ty', 'Tổng đã cấp', 'Đang sử dụng', 'Chưa sử dụng', 'Tỷ lệ sử dụng (%)'],
          rows: licRepData.usageStatus.bySoftware.map(r => [r.softwareName, r.companyName, r.totalCodes, r.usedCodes, r.unusedCodes, r.totalCodes ? Math.round((Number(r.usedCodes) || 0) * 1000 / r.totalCodes) / 10 : 0]) },
        { name: 'Mã chưa sử dụng', header: ['Mã license', 'Công ty', 'Phần mềm', 'Ngày cấp', 'Ngày hết hạn'],
          rows: licRepData.usageStatus.unusedCodes.map(r => [r.licenseCode, r.companyName, r.softwareName, r.issuedDate || '', r.expiryDate || 'Vĩnh viễn']) }
      ];
      downloadMultiSheetXlsxFile(`BaoCao_TinhTrangCapPhep_${new Date().toISOString().slice(0, 10)}.xlsx`, sheets);
    }

    // --- Báo cáo 6: Danh mục & Tổng quan Phần mềm (nguồn: tab "Phần mềm") ---
    function renderSoftwareOverviewReport(rows) {
      document.getElementById('licRepSoftwareOverviewTableBody').innerHTML = rows.length
        ? rows.map(r => `<tr><td class="border p-2">${escapeHtml(r.softwareName)}</td><td class="border p-2 font-mono">${escapeHtml(r.code)}</td><td class="border p-2 text-center">${LICENSE_TYPE_LABELS[r.licenseType] || r.licenseType}</td><td class="border p-2 text-center">${r.licenseType === 'PERPETUAL' ? '—' : (r.defaultDurationMonths ? r.defaultDurationMonths + ' tháng' : '—')}</td><td class="border p-2 text-center">${r.maxAssignees}</td><td class="border p-2 text-center font-semibold">${r.totalCodes}</td><td class="border p-2 text-center">${r.companyCount}</td><td class="border p-2 text-center text-teal-700 font-semibold">${r.employeeCount}</td></tr>`).join('')
        : '<tr><td colspan="8" class="text-center p-3 text-gray-400 italic">Chưa có phần mềm nào trong danh mục.</td></tr>';
    }
    function exportSoftwareOverviewXlsx() {
      if (!licRepData) return showToast('Chưa có dữ liệu để xuất.', 'warning');
      downloadXlsxFile(`BaoCao_DanhMucPhanMem_${new Date().toISOString().slice(0, 10)}.xlsx`,
        ['Tên phần mềm', 'Mã', 'Loại license', 'Thời hạn mặc định (tháng)', 'Số người/mã', 'Tổng đã cấp', 'Số công ty dùng', 'Số NV đang dùng'],
        licRepData.softwareOverview.map(r => [r.softwareName, r.code, LICENSE_TYPE_LABELS[r.licenseType] || r.licenseType, r.licenseType === 'PERPETUAL' ? '' : (r.defaultDurationMonths || ''), r.maxAssignees, r.totalCodes, r.companyCount, r.employeeCount]));
    }

    // --- Báo cáo 7: Lịch sử phát hành license (nguồn: tab "Phát hành license") ---
    function renderIssuanceHistoryReport(data) {
      const s = data.summary || {};
      document.getElementById('licRepIssuanceBatchCnt').textContent = (s.batchCount || 0).toLocaleString('vi-VN');
      document.getElementById('licRepIssuanceCodesGenerated').textContent = (s.codesGenerated || 0).toLocaleString('vi-VN');
      document.getElementById('licRepIssuanceTotalQuantity').textContent = (s.totalQuantity || 0).toLocaleString('vi-VN');
      document.getElementById('licRepIssuanceTableBody').innerHTML = data.rows.length
        ? data.rows.map(r => `<tr><td class="border p-2">${escapeHtml(fmtDateVN(r.issuedDate))}</td><td class="border p-2">${escapeHtml(r.companyName)}</td><td class="border p-2">${escapeHtml(r.softwareName)}</td><td class="border p-2">${r.roundName ? escapeHtml(r.roundName) : '<span class="text-gray-400">—</span>'}</td><td class="border p-2 text-center">${r.totalQuantity}</td><td class="border p-2 text-center">${r.codesGenerated > 0 ? '+' + r.codesGenerated : '0'}</td><td class="border p-2">${expiryLabel(r.expiryDate)}</td><td class="border p-2">${r.note ? escapeHtml(r.note) : '<span class="text-gray-400">—</span>'}</td></tr>`).join('')
        : '<tr><td colspan="8" class="text-center p-3 text-gray-400 italic">Không có lượt phát hành nào trong khoảng đã lọc.</td></tr>';
    }
    function exportIssuanceHistoryXlsx() {
      if (!licRepData) return showToast('Chưa có dữ liệu để xuất.', 'warning');
      downloadXlsxFile(`BaoCao_LichSuPhatHanh_${new Date().toISOString().slice(0, 10)}.xlsx`,
        ['Ngày cấp', 'Công ty', 'Phần mềm', 'Kỳ mua', 'Tổng số lượng', 'Mã mới sinh', 'Ngày hết hạn', 'Ghi chú'],
        licRepData.issuanceHistory.rows.map(r => [r.issuedDate, r.companyName, r.softwareName, r.roundName || '', r.totalQuantity, r.codesGenerated, r.expiryDate || 'Vĩnh viễn', r.note || '']));
    }

    // --- Báo cáo 8: Lịch sử thu hồi license (nguồn: Nhật ký hệ thống, lọc
    // riêng module LICENSE — không có bảng riêng lưu lịch sử thu hồi) ---
    function renderRevocationHistoryReport(data) {
      document.getElementById('licRepRevokeTotalCnt').textContent = (data.total || 0).toLocaleString('vi-VN');
      document.getElementById('licRepRevokeTableBody').innerHTML = data.rows.length
        ? data.rows.map(r => `<tr><td class="border p-2 whitespace-nowrap">${escapeHtml(r.timestamp)}</td><td class="border p-2">${escapeHtml(r.fullName || r.username)}</td><td class="border p-2 text-center">${r.revokeKind === 'auto' ? '<span class="text-[10px] font-bold text-amber-700 bg-amber-100 px-2 py-0.5 rounded-full whitespace-nowrap">Tự động (AD)</span>' : '<span class="text-[10px] font-bold text-gray-700 bg-gray-200 px-2 py-0.5 rounded-full whitespace-nowrap">Thủ công</span>'}</td><td class="border p-2">${escapeHtml(r.description)}</td></tr>`).join('')
        : '<tr><td colspan="4" class="text-center p-3 text-gray-400 italic">Không có lượt thu hồi nào trong khoảng đã lọc.</td></tr>';
      if (data.total > data.rows.length) {
        document.getElementById('licRepRevokeTruncatedNote').textContent = `Chỉ hiển thị ${data.rows.length}/${data.total} dòng gần nhất — thu hẹp khoảng ngày để xem đủ.`;
        document.getElementById('licRepRevokeTruncatedNote').classList.remove('hidden');
      } else {
        document.getElementById('licRepRevokeTruncatedNote').classList.add('hidden');
      }
    }
    function exportRevocationHistoryXlsx() {
      if (!licRepData) return showToast('Chưa có dữ liệu để xuất.', 'warning');
      downloadXlsxFile(`BaoCao_LichSuThuHoi_${new Date().toISOString().slice(0, 10)}.xlsx`,
        ['Ngày giờ', 'Người thực hiện', 'Loại', 'Nội dung'],
        licRepData.revocationHistory.rows.map(r => [r.timestamp, r.fullName || r.username, r.revokeKind === 'auto' ? 'Tự động (AD)' : 'Thủ công', r.description]));
    }

    // --- Báo cáo 9: Đăng ký mua bản quyền — Toàn bộ các kỳ (nguồn: tab
    // "Đăng ký mua bản quyền") ---
    function renderPurchaseRegistrationsAllReport(data) {
      const s = data.summary || {};
      document.getElementById('licRepRegAllTotalCnt').textContent = (s.total || 0).toLocaleString('vi-VN');
      document.getElementById('licRepRegAllPendingCnt').textContent = (s.pending || 0).toLocaleString('vi-VN');
      document.getElementById('licRepRegAllApprovedCnt').textContent = (s.approved || 0).toLocaleString('vi-VN');
      document.getElementById('licRepRegAllIssuedCnt').textContent = (s.issued || 0).toLocaleString('vi-VN');
      document.getElementById('licRepRegAllRejectedCnt').textContent = (s.rejected || 0).toLocaleString('vi-VN');
      document.getElementById('licRepRegAllTableBody').innerHTML = data.rows.length
        ? data.rows.map(r => `<tr><td class="border p-2">${escapeHtml(r.roundName)}</td><td class="border p-2">${escapeHtml(r.companyName)}</td><td class="border p-2">${escapeHtml(r.softwareName)}</td><td class="border p-2 text-center">${r.currentQuantity}</td><td class="border p-2 text-center">${r.requestedQuantity}</td><td class="border p-2 text-right">${formatMoney(r.totalAmount)}</td><td class="border p-2 text-center">${purchaseStatusBadge(r.status)}</td><td class="border p-2">${escapeHtml(fmtDateVN(r.createdAt))}</td></tr>`).join('')
        : '<tr><td colspan="8" class="text-center p-3 text-gray-400 italic">Không có đăng ký nào khớp bộ lọc.</td></tr>';
    }
    function exportPurchaseRegistrationsAllXlsx() {
      if (!licRepData) return showToast('Chưa có dữ liệu để xuất.', 'warning');
      downloadXlsxFile(`BaoCao_DangKyMuaBanQuyen_${new Date().toISOString().slice(0, 10)}.xlsx`,
        ['Kỳ mua', 'Công ty', 'Phần mềm', 'Đang dùng', 'Mua thực tế', 'Thành tiền', 'Trạng thái', 'Ngày đăng ký'],
        licRepData.purchaseRegistrationsAll.rows.map(r => [r.roundName, r.companyName, r.softwareName, r.currentQuantity, r.requestedQuantity, r.totalAmount, purchaseStatusLabelPlain(r.status), r.createdAt]));
    }
    function purchaseStatusLabelPlain(status) {
      return { ISSUED: 'Đã phát hành', APPROVED: 'Đã duyệt', REJECTED: 'Từ chối', PENDING: 'Chờ duyệt' }[status] || status;
    }

    // --- Báo cáo 10: Phát hành đăng ký mua — Tổng hợp theo Kỳ (nguồn: tab
    // "Phát hành đăng ký mua", góc nhìn Admin quản lý Kỳ mua) ---
    function renderRoundsSummaryReport(rows) {
      document.getElementById('licRepRoundsSummaryTableBody').innerHTML = rows.length
        ? rows.map(r => `<tr><td class="border p-2">${escapeHtml(r.roundName)}</td><td class="border p-2 text-center"><span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${r.roundStatus === 'OPEN' ? 'text-green-700 bg-green-100' : 'text-gray-600 bg-gray-200'}">${r.roundStatus === 'OPEN' ? 'Đang mở' : 'Đã đóng'}</span></td><td class="border p-2 text-center">${r.companyCount}</td><td class="border p-2 text-center">${r.totalQuantity}</td><td class="border p-2 text-right">${formatMoney(r.totalAmount)}</td><td class="border p-2 text-center text-teal-700 font-semibold">${r.issuedCount}</td><td class="border p-2 text-center text-amber-600 font-semibold">${r.pendingCount}</td></tr>`).join('')
        : '<tr><td colspan="7" class="text-center p-3 text-gray-400 italic">Chưa có kỳ mua nào.</td></tr>';
    }
    function exportRoundsSummaryXlsx() {
      if (!licRepData) return showToast('Chưa có dữ liệu để xuất.', 'warning');
      downloadXlsxFile(`BaoCao_TongHopKyMua_${new Date().toISOString().slice(0, 10)}.xlsx`,
        ['Kỳ mua', 'Trạng thái kỳ', 'Số công ty tham gia', 'Tổng SL đăng ký', 'Tổng thành tiền', 'Đã phát hành', 'Chờ duyệt'],
        licRepData.roundsSummary.map(r => [r.roundName, r.roundStatus === 'OPEN' ? 'Đang mở' : 'Đã đóng', r.companyCount, r.totalQuantity, r.totalAmount, r.issuedCount, r.pendingCount]));
    }

    // ============================================================
    // MODULE QUẢN LÝ CNTT — theo dõi hạn dịch vụ/bản quyền + email nhắc tự
    // động. Chỉ Admin truy cập được; người phụ trách 1 đầu mục không cần vào
    // app, chỉ cần nhận email nhắc (gửi thật qua SMTP đã cấu hình).
    // ============================================================
    const itAssetsDB = { categories: [], items: [], reminderConfig: { enabled: true, daysBeforeList: [30, 15, 7] }, lastCheckAt: null, loaded: false };

    async function loadItAssetsBootstrapData() {
      if (itAssetsDB.loaded) return;
      const data = await apiFetch('/api/it/bootstrap');
      itAssetsDB.categories = data.categories || [];
      itAssetsDB.items = data.items || [];
      itAssetsDB.reminderConfig = data.reminderConfig || { enabled: true, daysBeforeList: [30, 15, 7] };
      itAssetsDB.lastCheckAt = data.lastCheckAt || null;
      itAssetsDB.loaded = true;
    }

    function switchItAssetsSubTab(subName) {
      // (Sửa lỗi có sẵn) Trước đây chỉ check admin — user chỉ có
      // itAssetsManager (không phải Admin) bấm vào tab CNTT vẫn thấy nút
      // sidebar (do canManageItAssets ở enterApp cho qua) nhưng bấm vào lại
      // không hiện gì do hàm này return sớm; nay check đúng cả 3 quyền.
      if (!currentUser || !(currentUser.perms.admin || currentUser.perms.itAssetsManager || currentUser.perms.itAssetsViewer)) return;
      const subs = { items: 'itSubItems', categories: 'itSubCategories', config: 'itSubConfig' };
      const btns = { items: 'btnItSubItems', categories: 'btnItSubCategories', config: 'btnItSubConfig' };
      Object.keys(subs).forEach(key => {
        document.getElementById(subs[key]).classList.toggle('hidden', key !== subName);
        document.getElementById(btns[key]).classList.toggle('active', key === subName);
      });
      loadItAssetsBootstrapData().then(() => {
        if (subName === 'items') renderItItemsTable();
        if (subName === 'categories') renderItCategoriesTable();
        if (subName === 'config') renderItReminderConfigForm();
      });
    }

    // --- Đầu mục theo dõi ---
    // Phân loại theo số ngày còn lại tới hạn — dùng chung cho badge trạng
    // thái và bộ lọc "Trạng thái" (độc lập với cấu hình mốc nhắc email, chỉ
    // là gợi ý trực quan: ≤30 ngày coi là "Sắp hết hạn").
    function itItemDaysLeft(item) {
      const today = new Date(new Date().toDateString());
      const expiry = new Date(`${item.expiryDate}T00:00:00`);
      return Math.round((expiry - today) / 86400000);
    }
    function itItemStatusCode(item) {
      const daysLeft = itItemDaysLeft(item);
      if (daysLeft < 0) return 'EXPIRED';
      if (daysLeft <= 30) return 'SOON';
      return 'OK';
    }
    function itItemStatusBadge(item) {
      const daysLeft = itItemDaysLeft(item);
      const code = itItemStatusCode(item);
      if (code === 'EXPIRED') return `<span class="text-[10px] font-bold text-red-700 bg-red-100 px-2 py-0.5 rounded-full whitespace-nowrap">Đã hết hạn (${Math.abs(daysLeft)} ngày trước)</span>`;
      if (code === 'SOON') return `<span class="text-[10px] font-bold text-amber-700 bg-amber-100 px-2 py-0.5 rounded-full whitespace-nowrap">Sắp hết hạn (còn ${daysLeft} ngày)</span>`;
      return `<span class="text-[10px] font-bold text-green-700 bg-green-100 px-2 py-0.5 rounded-full whitespace-nowrap">Còn hạn</span>`;
    }
    function populateItCategoryFilterSelect() {
      const sel = document.getElementById('itFilterCategory');
      const keep = sel.value;
      sel.innerHTML = '<option value="">-- Tất cả danh mục --</option>' + itAssetsDB.categories.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
      sel.value = keep;
    }
    function itOwnerLabel(item) {
      if (item.ownerUserId) {
        const u = DB.users.find(x => x.id === item.ownerUserId);
        if (u) return escapeHtml(u.name);
      }
      if (item.ownerEmail) return escapeHtml(item.ownerEmail);
      return '<span class="text-gray-400">— (chỉ Admin)</span>';
    }
    function renderItItemsTable() {
      const tbody = document.getElementById('itItemsTableBody');
      populateItCategoryFilterSelect();

      const search = document.getElementById('itFilterSearch').value.trim().toLowerCase();
      const categoryId = document.getElementById('itFilterCategory').value;
      const status = document.getElementById('itFilterStatus').value;
      const activeFilter = document.getElementById('itFilterActive').value;
      const rows = itAssetsDB.items.filter(i => {
        if (search && !i.name.toLowerCase().includes(search)) return false;
        if (categoryId && String(i.categoryId) !== categoryId) return false;
        if (status && itItemStatusCode(i) !== status) return false;
        if (activeFilter !== '' && (i.active ? '1' : '0') !== activeFilter) return false;
        return true;
      });

      if (itAssetsDB.items.length === 0) {
        tbody.innerHTML = `<tr><td colspan="9" class="text-center text-gray-500 p-4">Chưa có đầu mục nào — bấm "+ Thêm đầu mục" để bắt đầu.</td></tr>`;
        renderPaginationBar('itItemsPaginationBox', 'itItems', 0, 'renderItItemsTable', { itemLabel: 'đầu mục' });
        return;
      }
      if (rows.length === 0) {
        tbody.innerHTML = `<tr><td colspan="9" class="text-center text-gray-500 p-4">Không có đầu mục nào khớp bộ lọc.</td></tr>`;
        renderPaginationBar('itItemsPaginationBox', 'itItems', 0, 'renderItItemsTable', { itemLabel: 'đầu mục' });
        return;
      }
      const pageOffset = (getPaginationState('itItems').page - 1) * getPaginationState('itItems').pageSize;
      const pageItems = paginateSlice('itItems', rows);
      tbody.innerHTML = pageItems.map((i, idx) => {
        const cat = itAssetsDB.categories.find(c => c.id === i.categoryId);
        return `
        <tr class="hover:bg-gray-50 ${i.active ? '' : 'opacity-50'}">
          <td class="border p-2">${pageOffset + idx + 1}</td>
          <td class="border p-2 font-semibold">${escapeHtml(i.name)}</td>
          <td class="border p-2">${escapeHtml(cat ? cat.name : '—')}</td>
          <td class="border p-2">${escapeHtml(i.provider || '—')}</td>
          <td class="border p-2 whitespace-nowrap">${fmtDateVN(i.expiryDate)}</td>
          <td class="border p-2">${itItemStatusBadge(i)}</td>
          <td class="border p-2">${itOwnerLabel(i)}</td>
          <td class="border p-2 text-right whitespace-nowrap">${i.cost === null ? '—' : formatMoney(i.cost)}</td>
          <td class="border p-2 text-center whitespace-nowrap">
            <button ${dc('openItItemModal', i.id)} class="px-1.5 py-0.5 rounded hover:bg-brand-100 text-brand-700" title="Sửa">✏️</button>
            <button ${dc('deleteItItem', i.id)} class="px-1.5 py-0.5 rounded hover:bg-red-100 text-red-600" title="Xóa">🗑️</button>
          </td>
        </tr>
      `;
      }).join('');
      renderPaginationBar('itItemsPaginationBox', 'itItems', rows.length, 'renderItItemsTable', { itemLabel: 'đầu mục' });
    }
    function openItItemModal(id) {
      document.getElementById('itItemModalTitle').textContent = id ? 'Sửa đầu mục' : 'Thêm đầu mục';
      document.getElementById('itItemEditId').value = id || '';
      const item = itAssetsDB.items.find(x => x.id === id);
      document.getElementById('itItemCategory').innerHTML = '<option value="">-- Chọn danh mục --</option>' + itAssetsDB.categories.filter(c => c.active).map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
      document.getElementById('itItemOwnerUser').innerHTML = '<option value="">-- Không chọn --</option>' + DB.users.filter(u => u.active !== false).map(u => `<option value="${u.id}">${escapeHtml(u.name)} (${u.username})</option>`).join('');
      document.getElementById('itItemName').value = item ? item.name : '';
      document.getElementById('itItemCategory').value = item ? item.categoryId : '';
      document.getElementById('itItemProvider').value = item ? (item.provider || '') : '';
      document.getElementById('itItemStartDate').value = item ? (item.startDate || '') : '';
      document.getElementById('itItemExpiryDate').value = item ? item.expiryDate : '';
      document.getElementById('itItemDescription').value = item ? (item.description || '') : '';
      document.getElementById('itItemOwnerUser').value = item && item.ownerUserId ? item.ownerUserId : '';
      document.getElementById('itItemOwnerEmail').value = item ? (item.ownerEmail || '') : '';
      document.getElementById('itItemCost').value = item && item.cost !== null && item.cost !== undefined ? digitsToThousands(String(item.cost)) : '';
      document.getElementById('itItemActive').checked = item ? !!item.active : true;
      openLicenseModal('itItemModal');
    }
    async function saveItItem() {
      const id = document.getElementById('itItemEditId').value;
      const name = document.getElementById('itItemName').value.trim();
      const categoryId = Number(document.getElementById('itItemCategory').value);
      const provider = document.getElementById('itItemProvider').value.trim();
      const startDate = document.getElementById('itItemStartDate').value;
      const expiryDate = document.getElementById('itItemExpiryDate').value;
      const description = document.getElementById('itItemDescription').value.trim();
      const ownerUserId = document.getElementById('itItemOwnerUser').value;
      const ownerEmail = document.getElementById('itItemOwnerEmail').value.trim();
      const costRaw = document.getElementById('itItemCost').value.trim();
      const active = document.getElementById('itItemActive').checked;
      if (!name) return showToast('Vui lòng nhập Tên đầu mục.', 'warning');
      if (!categoryId) return showToast('Vui lòng chọn Danh mục.', 'warning');
      if (!expiryDate) return showToast('Vui lòng chọn Ngày hết hạn.', 'warning');
      const body = { name, categoryId, provider, startDate: startDate || null, expiryDate, description, ownerUserId: ownerUserId || null, ownerEmail, cost: costRaw === '' ? null : parseThousandsInput(costRaw), active };
      try {
        if (id) {
          await apiFetch(`/api/it/items/${id}`, { method: 'PUT', body: JSON.stringify(body) });
          showToast(`Đã cập nhật đầu mục "${name}".`, 'success');
        } else {
          await apiFetch('/api/it/items', { method: 'POST', body: JSON.stringify(body) });
          showToast(`Đã thêm đầu mục "${name}".`, 'success');
        }
        closeLicenseModal('itItemModal');
        itAssetsDB.loaded = false;
        await loadItAssetsBootstrapData();
        renderItItemsTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function deleteItItem(id) {
      const item = itAssetsDB.items.find(x => x.id === id);
      const ok = await showConfirm({ title: 'Xóa đầu mục', message: `Xóa đầu mục "${item ? item.name : ''}"? Hành động này không thể hoàn tác.`, danger: true, confirmText: 'Xóa' });
      if (!ok) return;
      try {
        await apiFetch(`/api/it/items/${id}`, { method: 'DELETE' });
        showToast('Đã xóa đầu mục.', 'success');
        itAssetsDB.loaded = false;
        await loadItAssetsBootstrapData();
        renderItItemsTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    // File mẫu / nhập-xuất Excel — cùng cơ chế downloadXlsxFile/readXlsxRows
    // dùng cho Tổ chức công ty/Nhân viên module License (xem chú thích ở đó).
    // "Danh mục" trong file là TÊN (không phải ID) — phải khớp đúng tên 1
    // Danh mục đã có trong Hệ thống > Quản lý CNTT trước khi nhập.
    const IT_ITEM_XLSX_HEADER_KEYS = ['ten_dau_muc', 'danh_muc', 'nha_cung_cap', 'ngay_bat_dau', 'ngay_het_han', 'chi_phi', 'nguoi_phu_trach_email', 'mo_ta'];
    function downloadItItemTemplate() {
      const sampleCategory = itAssetsDB.categories.find(c => c.active) || itAssetsDB.categories[0];
      downloadXlsxFile('mau_dau_muc_cntt.xlsx', IT_ITEM_XLSX_HEADER_KEYS, [
        ['Bản quyền Firewall FortiGate', sampleCategory ? sampleCategory.name : 'Phần mềm hệ thống', 'Công ty ABC', '2026-01-01', '2027-01-01', '15000000', 'nguoivanhanh@congty.vn', 'Gia hạn hàng năm'],
      ]);
    }
    function exportItItemsXlsx() {
      const rows = itAssetsDB.items.map(i => {
        const cat = itAssetsDB.categories.find(c => c.id === i.categoryId);
        return [i.name, cat ? cat.name : '', i.provider || '', i.startDate || '', i.expiryDate, i.cost === null ? '' : i.cost, i.ownerEmail || '', i.description || ''];
      });
      downloadXlsxFile(`dau_muc_cntt_export_${Date.now()}.xlsx`, IT_ITEM_XLSX_HEADER_KEYS, rows);
    }
    async function importItItemsXlsx(e) {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const rows = await readXlsxRows(file, IT_ITEM_XLSX_HEADER_KEYS);
        let result = await apiFetch('/api/it/items/import', { method: 'POST', body: JSON.stringify({ rows }) });
        if (result.needsConfirmation) {
          const duplicateAction = await resolveXlsxDuplicateAction(result.duplicateCount, result.duplicateLabels);
          if (!duplicateAction) { e.target.value = ''; return; }
          result = await apiFetch('/api/it/items/import', { method: 'POST', body: JSON.stringify({ rows, duplicateAction }) });
        }
        showToast(`Đã nhập ${result.created} đầu mục mới, cập nhật ${result.updated || 0}${result.skipped ? `, bỏ qua ${result.skipped} dòng trùng` : ''}.`, 'success');
        reportImportErrors(result.errors);
        itAssetsDB.loaded = false;
        await loadItAssetsBootstrapData();
        renderItItemsTable();
      } catch (err) {
        showToast(err.message || 'Không thể nhập file Excel.', 'danger');
      }
      e.target.value = '';
    }

    // --- Danh mục ---
    function renderItCategoriesTable() {
      const tbody = document.getElementById('itCategoriesTableBody');
      if (itAssetsDB.categories.length === 0) {
        tbody.innerHTML = `<tr><td colspan="5" class="text-center text-gray-500 p-4">Chưa có danh mục nào — bấm "+ Thêm danh mục" để bắt đầu.</td></tr>`;
        return;
      }
      tbody.innerHTML = itAssetsDB.categories.map((c, i) => {
        const cnt = itAssetsDB.items.filter(it => it.categoryId === c.id).length;
        return `
        <tr class="hover:bg-gray-50">
          <td class="border p-2">${i + 1}</td>
          <td class="border p-2 font-semibold">${escapeHtml(c.name)}</td>
          <td class="border p-2 text-center">${cnt}</td>
          <td class="border p-2 text-center">${c.active ? '<span class="text-[10px] font-bold text-green-700 bg-green-100 px-2 py-0.5 rounded-full">Đang dùng</span>' : '<span class="text-[10px] font-bold text-gray-600 bg-gray-200 px-2 py-0.5 rounded-full">Ngừng dùng</span>'}</td>
          <td class="border p-2 text-center whitespace-nowrap">
            <button ${dc('openItCategoryModal', c.id)} class="px-1.5 py-0.5 rounded hover:bg-brand-100 text-brand-700" title="Sửa">✏️</button>
            <button ${dc('deleteItCategory', c.id)} class="px-1.5 py-0.5 rounded hover:bg-red-100 text-red-600" title="Xóa">🗑️</button>
          </td>
        </tr>
      `;
      }).join('');
    }
    function openItCategoryModal(id) {
      document.getElementById('itCategoryModalTitle').textContent = id ? 'Sửa danh mục' : 'Thêm danh mục';
      document.getElementById('itCategoryEditId').value = id || '';
      const cat = itAssetsDB.categories.find(x => x.id === id);
      document.getElementById('itCategoryName').value = cat ? cat.name : '';
      document.getElementById('itCategoryActive').checked = cat ? !!cat.active : true;
      openLicenseModal('itCategoryModal');
    }
    async function saveItCategory() {
      const id = document.getElementById('itCategoryEditId').value;
      const name = document.getElementById('itCategoryName').value.trim();
      const active = document.getElementById('itCategoryActive').checked;
      if (!name) return showToast('Vui lòng nhập Tên danh mục.', 'warning');
      try {
        if (id) {
          await apiFetch(`/api/it/categories/${id}`, { method: 'PUT', body: JSON.stringify({ name, active }) });
          showToast(`Đã cập nhật danh mục "${name}".`, 'success');
        } else {
          await apiFetch('/api/it/categories', { method: 'POST', body: JSON.stringify({ name }) });
          showToast(`Đã thêm danh mục "${name}".`, 'success');
        }
        closeLicenseModal('itCategoryModal');
        itAssetsDB.loaded = false;
        await loadItAssetsBootstrapData();
        renderItCategoriesTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function deleteItCategory(id) {
      const cat = itAssetsDB.categories.find(x => x.id === id);
      const ok = await showConfirm({ title: 'Xóa danh mục', message: `Xóa danh mục "${cat ? cat.name : ''}"?`, danger: true, confirmText: 'Xóa' });
      if (!ok) return;
      try {
        await apiFetch(`/api/it/categories/${id}`, { method: 'DELETE' });
        showToast('Đã xóa danh mục.', 'success');
        itAssetsDB.loaded = false;
        await loadItAssetsBootstrapData();
        renderItCategoriesTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    // --- Cấu hình nhắc hẹn ---
    function renderItReminderConfigForm() {
      document.getElementById('itCfgEnabled').checked = itAssetsDB.reminderConfig.enabled;
      document.getElementById('itCfgDaysBefore').value = (itAssetsDB.reminderConfig.daysBeforeList || []).join(', ');
      document.getElementById('itCfgLastCheckLabel').textContent = itAssetsDB.lastCheckAt
        ? `Lần kiểm tra gần nhất: ${new Date(itAssetsDB.lastCheckAt).toLocaleString('vi-VN')}`
        : 'Chưa từng kiểm tra lần nào.';
    }
    async function saveItReminderConfig() {
      const enabled = document.getElementById('itCfgEnabled').checked;
      const daysBeforeList = document.getElementById('itCfgDaysBefore').value.split(',').map(s => Number(s.trim())).filter(n => Number.isFinite(n));
      if (!daysBeforeList.length) return showToast('Vui lòng nhập ít nhất 1 mốc nhắc (số ngày).', 'warning');
      try {
        const result = await apiFetch('/api/it/reminder-config', { method: 'PUT', body: JSON.stringify({ enabled, daysBeforeList }) });
        itAssetsDB.reminderConfig = result.reminderConfig;
        renderItReminderConfigForm();
        showToast('Đã lưu cấu hình nhắc hẹn.', 'success');
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function runItCheckExpiryNow() {
      try {
        const result = await apiFetch('/api/it/check-expiry-now', { method: 'POST' });
        itAssetsDB.loaded = false;
        await loadItAssetsBootstrapData();
        renderItReminderConfigForm();
        showToast(`Đã kiểm tra ${result.checked} đầu mục, gửi ${result.sent} email nhắc.`, 'success');
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }

    // =====================================================================
    // MODULE QUẢN LÝ NGÂN SÁCH (budget2) — độc lập với module Bản quyền, quy
    // trình 3 giai đoạn Đề xuất -> Phê duyệt -> Sử dụng. Xem chú thích chi
    // tiết ở schema.sql / server.js.
    // =====================================================================
    const budget2DB = { lines: [], companies: [], orgUnits: [], categories: [], software: [], loaded: false };
    let budget2ReportsData = null;
    const budget2ReportFilters = {
      mode: 'single',
      dimension: 'total', budgetType: '', year: '', month: '',
      compareDimension: 'total', compareMetric: 'approved', compareType: ''
    };
    // Dữ liệu đang hiển thị trong bảng báo cáo hiện tại — luôn cập nhật lại
    // mỗi lần render, để "Xuất Excel báo cáo" xuất ĐÚNG những gì đang xem
    // (không phải gọi lại API/tính lại) và giữ số liệu là số thật, không phải
    // chuỗi đã format tiền tệ.
    let budget2ReportExport = { header: [], rows: [], filename: 'bao_cao_ngan_sach.xlsx' };

    // Phân trang cho các bảng "Tra cứu chi tiết" (cả 2 chế độ Theo kỳ/So
    // sánh nhiều kỳ) — trước đây render nguyên 1 bảng dài không giới hạn, lọc
    // theo Công ty/Phòng-Ban-Khối với danh sách dài (VD nhiều chục công ty x
    // OPEX/CAPEX) tràn rất dài, khó dò. "Xuất Excel báo cáo" vẫn xuất ĐẦY ĐỦ
    // toàn bộ dữ liệu đã lọc (không bị giới hạn theo trang) — chỉ phần hiện
    // trên màn hình mới phân trang.
    const BUDGET2_REPORT_PAGE_SIZE = 15;
    let budget2ReportTablePage = 1;
    function budget2ReportPaginate(rows) {
      const totalPages = Math.max(1, Math.ceil(rows.length / BUDGET2_REPORT_PAGE_SIZE));
      if (budget2ReportTablePage > totalPages) budget2ReportTablePage = totalPages;
      const start = (budget2ReportTablePage - 1) * BUDGET2_REPORT_PAGE_SIZE;
      return { pageRows: rows.slice(start, start + BUDGET2_REPORT_PAGE_SIZE), totalPages };
    }
    function budget2ReportPaginationHtml(totalPages) {
      if (totalPages <= 1) return '';
      let btns = '';
      for (let p = 1; p <= totalPages; p++) {
        btns += `<button ${dc('onBudget2ReportPageChange', p)} class="text-[11px] font-bold px-2.5 py-1 rounded border ${p === budget2ReportTablePage ? 'bg-blue-600 border-blue-600 text-white' : 'bg-white text-gray-700'}">${p}</button>`;
      }
      return `<div class="flex justify-center flex-wrap gap-1 py-2 bg-gray-50 border-t">${btns}</div>`;
    }
    function onBudget2ReportPageChange(page) {
      budget2ReportTablePage = page;
      renderBudget2ReportTable();
    }

    async function loadBudget2BootstrapData() {
      if (budget2DB.loaded) return;
      const data = await apiFetch('/api/budget2/bootstrap');
      budget2DB.lines = data.lines || [];
      budget2DB.companies = data.companies || [];
      budget2DB.orgUnits = data.orgUnits || [];
      budget2DB.categories = data.categories || [];
      budget2DB.software = data.software || [];
      budget2DB.loaded = true;
    }

    function switchBudget2SubTab(subName) {
      if (!currentUser || !(currentUser.perms.admin || currentUser.perms.budgetManager || currentUser.perms.budgetViewer || currentUser.perms.budgetApprover
          || currentUser.perms.budgetDeptTransfer || currentUser.perms.budgetDeptViewer || currentUser.perms.budgetDeptReportViewer
          || currentUser.perms.budgetSubmitProposal || currentUser.perms.budgetSubmitApproved || currentUser.perms.budgetSelfApprove)) return;
      const subs = { propose: 'budget2SubPropose', approved: 'budget2SubApproved', used: 'budget2SubUsed', reports: 'budget2SubReports' };
      const btns = { propose: 'btnBudget2SubPropose', approved: 'btnBudget2SubApproved', used: 'btnBudget2SubUsed', reports: 'btnBudget2SubReports' };
      Object.keys(subs).forEach(key => {
        document.getElementById(subs[key]).classList.toggle('hidden', key !== subName);
        document.getElementById(btns[key]).classList.toggle('active', key === subName);
      });
      loadBudget2BootstrapData().then(() => {
        if (subName === 'propose') renderBudget2ProposedTable();
        if (subName === 'approved') renderBudget2ApprovedTable();
        if (subName === 'used') renderBudget2UsedTable();
        if (subName === 'reports') renderBudget2Reports();
      }).catch(err => showToast(err.message || 'Không thể tải dữ liệu module Quản lý Ngân sách.', 'danger'));
    }

    function budget2CompanyName(id) {
      const c = budget2DB.companies.find(x => x.id === Number(id));
      return c ? c.name : '';
    }
    // Loại công ty là thuộc tính CỐ ĐỊNH của công ty (lic_companies.company_type,
    // xem schema.sql) — không lưu/chọn riêng trên từng dòng ngân sách, luôn suy
    // ra từ companyId. Dùng chung 3 màu này cho mọi nơi hiển thị Loại công ty
    // (bảng + biểu đồ báo cáo) để nhất quán, đã kiểm tra phân biệt màu qua
    // node scripts/validate_palette.js (dataviz skill) — PASS toàn bộ 3 tiêu chí.
    const BUDGET2_COMPANY_TYPE_LABELS = { BRGGROUP: 'BRGGROUP', CTTV: 'CTTV', KHAC: 'Khác' };
    const BUDGET2_COMPANY_TYPE_COLORS = { BRGGROUP: 'text-emerald-800 bg-emerald-100', CTTV: 'text-amber-800 bg-amber-100', KHAC: 'text-indigo-800 bg-indigo-100' };
    const BUDGET2_COMPANY_TYPE_CHART_COLORS = { BRGGROUP: '#047857', CTTV: '#b45309', KHAC: '#4338ca' };
    function budget2CompanyType(id) {
      const c = budget2DB.companies.find(x => x.id === Number(id));
      return c ? (c.companyType || 'KHAC') : null;
    }
    function budget2CompanyTypeBadge(type) {
      if (!type) return '<span class="text-gray-400 italic">—</span>';
      const label = BUDGET2_COMPANY_TYPE_LABELS[type] || type;
      const color = BUDGET2_COMPANY_TYPE_COLORS[type] || 'text-slate-700 bg-slate-100';
      return `<span class="text-[10px] font-bold ${color} px-2 py-0.5 rounded whitespace-nowrap">${escapeHtml(label)}</span>`;
    }
    function budget2OrgUnitName(id) {
      const u = budget2DB.orgUnits.find(x => x.id === Number(id));
      return u ? u.name : '';
    }
    function budget2TypeBadge(type) {
      return type === 'CAPEX'
        ? '<span class="text-[10px] font-bold text-purple-700 bg-purple-100 px-2 py-0.5 rounded-full whitespace-nowrap">CAPEX</span>'
        : '<span class="text-[10px] font-bold text-sky-700 bg-sky-100 px-2 py-0.5 rounded-full whitespace-nowrap">OPEX</span>';
    }
    function budget2StatusBadge(status) {
      const map = {
        SUBMITTED: '<span class="text-[10px] font-bold text-amber-700 bg-amber-100 px-2 py-0.5 rounded-full whitespace-nowrap">Chờ duyệt</span>',
        APPROVED: '<span class="text-[10px] font-bold text-green-700 bg-green-100 px-2 py-0.5 rounded-full whitespace-nowrap">Đã duyệt</span>',
        REJECTED: '<span class="text-[10px] font-bold text-red-700 bg-red-100 px-2 py-0.5 rounded-full whitespace-nowrap">Từ chối</span>',
        DRAFT: '<span class="text-[10px] font-bold text-gray-700 bg-gray-100 px-2 py-0.5 rounded-full whitespace-nowrap">Nháp</span>'
      };
      return map[status] || status;
    }
    // (Chuyển sang Phê duyệt) 1 đề xuất coi là "đã chuyển" nếu đã tồn tại 1
    // dòng ở giai đoạn Phê duyệt có source_line_id trỏ về đúng đề xuất này —
    // không cần thêm cột CSDL, tự đúng ngay cả khi dòng Phê duyệt đó sau này
    // bị xóa (đề xuất lại chuyển được, hợp lý vì bản sao không còn tồn tại).
    function budget2ProposalTransferred(proposalId) {
      return budget2DB.lines.some(x => x.stage === 'APPROVED' && x.sourceLineId === proposalId);
    }
    // (Thông tin người tạo/sửa) Hiện thêm dưới badge Trạng thái ở cả 3 tab
    // Đề xuất/Phê duyệt/Sử dụng — trước đây không có cách nào biết ai tạo/sửa
    // 1 dòng (chỉ có "Đã xử lý bởi X" cho hành động Duyệt/Từ chối). createdBy
    // không đổi sau khi tạo; updatedBy cập nhật ở CẢ 2 trường hợp sửa nội dung
    // (PUT) và bấm "Gửi phê duyệt" (coi là 1 hành động cập nhật) — chỉ hiện
    // dòng "Sửa/gửi" khi khác người tạo, tránh lặp thông tin khi không ai
    // khác từng đụng vào dòng đó.
    function budget2PeopleInfoHtml(l) {
      const parts = [];
      if (l.createdBy) parts.push(`Tạo: ${escapeHtml(l.createdBy)}`);
      if (l.updatedBy && l.updatedBy !== l.createdBy) parts.push(`Sửa/gửi: ${escapeHtml(l.updatedBy)}`);
      if (!parts.length) return '';
      return `<div class="text-[10px] text-gray-400 mt-1 leading-tight">${parts.join('<br>')}</div>`;
    }
    // (Đợt gộp danh mục) "Danh mục" của Ngân sách trước đây là 4 giá trị viết
    // cứng — nay đọc từ budget2DB.categories (Hệ thống > Quản lý danh mục),
    // Admin thêm được danh mục mới ngoài 4 mã gốc. 4 mã gốc vẫn giữ đúng màu
    // cũ cho quen mắt; danh mục MỚI (không nằm trong 4 mã gốc) dùng 1 màu
    // trung tính chung — không tự sinh màu ngẫu nhiên để tránh lặp/khó phân biệt.
    const BUDGET2_CATEGORY_BADGE_COLORS = {
      SOFTWARE: 'text-blue-700 bg-blue-100', HARDWARE: 'text-orange-700 bg-orange-100',
      SERVICE: 'text-teal-700 bg-teal-100', SYSTEM: 'text-violet-700 bg-violet-100'
    };
    function budget2CategoryLabel(code) {
      const c = budget2DB.categories.find(x => x.code === code);
      return c ? c.name : '';
    }
    function budget2CategoryBadge(cat) {
      const label = budget2CategoryLabel(cat);
      if (!label) return '<span class="text-gray-400 italic">—</span>';
      const color = BUDGET2_CATEGORY_BADGE_COLORS[cat] || 'text-slate-700 bg-slate-100';
      return `<span class="text-[10px] font-bold ${color} px-2 py-0.5 rounded-full whitespace-nowrap">${escapeHtml(label)}</span>`;
    }
    // (Trạng thái "Phần mềm liên kết") Chỉ Danh mục = Phần mềm mới có ô
    // "Phần mềm liên kết" (xem onBudget2LineCategoryChange) — dòng thuộc danh
    // mục khác (Phần cứng/Dịch vụ/Hệ thống) không hề có khái niệm này nên
    // KHÔNG được tính là "Chưa liên kết" (gây hiểu lầm là thiếu sót cần bổ
    // sung) mà phải hiện rõ "Không phải liên kết".
    const BUDGET2_LINK_STATUS_LABEL = { LINKED: 'Đã liên kết', UNLINKED: 'Chưa liên kết', NA: 'Không phải liên kết' };
    function budget2LinkStatus(l) {
      if (l.itemCategory !== 'SOFTWARE') return 'NA';
      return l.softwareId ? 'LINKED' : 'UNLINKED';
    }
    function budget2LinkStatusBadge(l) {
      const st = budget2LinkStatus(l);
      if (st === 'LINKED') return `<span class="text-[10px] font-bold text-success-700 bg-success-100 px-2 py-0.5 rounded-full whitespace-nowrap">Đã liên kết</span>`;
      if (st === 'UNLINKED') return `<span class="text-[10px] font-bold text-amber-700 bg-amber-100 px-2 py-0.5 rounded-full whitespace-nowrap">Chưa liên kết</span>`;
      return `<span class="text-[10px] font-semibold text-gray-400 bg-gray-100 px-2 py-0.5 rounded-full whitespace-nowrap">Không phải liên kết</span>`;
    }
    // --- Hệ thống > Quản lý danh mục > Danh mục hệ thống (Ngân sách) — CRUD
    // cho budget2_item_categories, dùng chung logic tải dữ liệu với module
    // Ngân sách (budget2DB) vì cùng 1 nguồn dữ liệu, chỉ khác nơi hiển thị. ---
    // Danh sách RIÊNG cho màn quản lý này (Admin, kể cả danh mục đã ẩn) — KHÔNG
    // dùng chung biến budget2DB.categories, vì biến đó chỉ chứa danh mục đang
    // active (phục vụ ô chọn khi tạo dòng ngân sách) — ghi đè nó ở đây sẽ làm
    // sai lệch mọi ô chọn Danh mục ở module Ngân sách nếu Admin từng mở qua
    // tab Quản lý danh mục trong cùng phiên làm việc.
    let budget2AdminCategories = [];
    function renderBudget2CategoryTable() {
      const tbody = document.getElementById('budget2CategoryTableBody');
      if (!tbody) return;
      if (!budget2AdminCategories.length) {
        tbody.innerHTML = `<tr><td colspan="4" class="text-center text-gray-400 p-4">Chưa có danh mục nào — bấm "+ Thêm danh mục" để bắt đầu.</td></tr>`;
        return;
      }
      tbody.innerHTML = budget2AdminCategories.map(c => `
        <tr class="${c.active ? '' : 'opacity-50'}">
          <td class="border p-2">${escapeHtml(c.name)}</td>
          <td class="border p-2 font-mono text-[11px]">${escapeHtml(c.code)}</td>
          <td class="border p-2 text-center">${c.active ? '✅' : '—'}</td>
          <td class="border p-2 text-center whitespace-nowrap">
            <button ${dc('openBudget2CategoryModal', c.id)} class="px-1.5 py-0.5 rounded hover:bg-brand-100 text-brand-700">✏️ Sửa</button>
            <button ${dc('deleteBudget2Category', c.id, `${escapeJsAttr(c.name)}`)} class="px-1.5 py-0.5 rounded hover:bg-red-100 text-red-600">🗑️ Xóa</button>
          </td>
        </tr>
      `).join('');
    }
    // GET /api/budget2/categories trả về TOÀN BỘ (kể cả đã ẩn) — riêng cho màn
    // quản lý này; budget2DB.categories (từ bootstrap Ngân sách) chỉ có danh
    // mục đang active, dùng cho các ô chọn/lọc khi tạo dòng ngân sách, không
    // đủ để hiển thị đúng ở đây (sẽ thiếu các danh mục đã ẩn).
    async function loadAllBudget2CategoriesForAdmin() {
      const data = await apiFetch('/api/budget2/categories');
      budget2AdminCategories = data.categories || [];
    }
    function openBudget2CategoryModal(id) {
      const item = id ? budget2AdminCategories.find(c => c.id === id) : null;
      document.getElementById('budget2CategoryModalTitle').textContent = item ? 'Sửa danh mục' : 'Thêm danh mục';
      document.getElementById('budget2CategoryId').value = item ? item.id : '';
      document.getElementById('budget2CategoryName').value = item ? item.name : '';
      document.getElementById('budget2CategoryActiveWrap').classList.toggle('hidden', !item);
      document.getElementById('budget2CategoryActive').checked = item ? item.active : true;
      openLicenseModal('budget2CategoryModal');
    }
    async function saveBudget2Category() {
      const id = document.getElementById('budget2CategoryId').value;
      const name = document.getElementById('budget2CategoryName').value.trim();
      const active = document.getElementById('budget2CategoryActive').checked;
      if (!name) return showToast('Vui lòng nhập Tên danh mục.', 'warning');
      try {
        if (id) {
          await apiFetch(`/api/budget2/categories/${id}`, { method: 'PUT', body: JSON.stringify({ name, active }) });
          showToast('Đã cập nhật danh mục.', 'success');
        } else {
          await apiFetch('/api/budget2/categories', { method: 'POST', body: JSON.stringify({ name }) });
          showToast('Đã thêm danh mục.', 'success');
        }
        closeLicenseModal('budget2CategoryModal');
        await loadAllBudget2CategoriesForAdmin();
        renderBudget2CategoryTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    async function deleteBudget2Category(id, name) {
      const ok = await showConfirm({ title: 'Xóa danh mục', message: `Xóa hẳn "${name}"? Chỉ xóa được nếu chưa có dòng Ngân sách nào dùng danh mục này — nếu đã dùng, hãy sửa và bỏ chọn "Đang dùng" thay vì xóa.`, danger: true, confirmText: 'Xóa' });
      if (!ok) return;
      try {
        await apiFetch(`/api/budget2/categories/${id}`, { method: 'DELETE' });
        showToast(`Đã xóa "${name}".`, 'success');
        await loadAllBudget2CategoriesForAdmin();
        renderBudget2CategoryTable();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    }
    function budget2UsageStatusBadge(status) {
      const map = {
        NOT_USED: '<span class="text-[10px] font-bold text-gray-700 bg-gray-100 px-2 py-0.5 rounded-full whitespace-nowrap">Chưa sử dụng</span>',
        PARTIALLY_USED: '<span class="text-[10px] font-bold text-amber-700 bg-amber-100 px-2 py-0.5 rounded-full whitespace-nowrap">Sử dụng từng phần</span>',
        USED: '<span class="text-[10px] font-bold text-green-700 bg-green-100 px-2 py-0.5 rounded-full whitespace-nowrap">Đã sử dụng</span>'
      };
      return map[status] || status;
    }
    function budget2CompanyOrgLabel(l) {
      const parts = [budget2CompanyName(l.companyId), budget2OrgUnitName(l.orgUnitId)].filter(Boolean);
      return parts.length ? escapeHtml(parts.join(' / ')) : '<span class="text-gray-400 italic">(chưa gán)</span>';
    }
    function budget2CompanyCell(l) {
      const name = budget2CompanyName(l.companyId);
      return name ? escapeHtml(name) : '<span class="text-gray-400 italic">—</span>';
    }
    function budget2OrgUnitCell(l) {
      const name = budget2OrgUnitName(l.orgUnitId);
      return name ? escapeHtml(name) : '<span class="text-gray-400 italic">—</span>';
    }

    // --- Nhập/Xuất Excel (dùng chung cho cả Đề xuất và Phê duyệt) ---
    // "Loại công ty" chỉ mang tính THAM KHẢO/đối chiếu khi nhập — giá trị THẬT
    // luôn lấy từ chính công ty (lic_companies.company_type, sửa ở Hệ thống >
    // Quản lý danh mục > Tổ chức công ty), không lưu riêng theo từng dòng ngân
    // sách. Để trống khi nhập cũng được; nếu điền mà không khớp đúng loại thật
    // của công ty đó, server báo lỗi dòng đó để tránh nhầm mã công ty.
    const BUDGET2_XLSX_HEADER_LABELS = ['Nội dung', 'Mô tả', 'Số lượng', 'Đơn giá', 'VAT (%)', 'Loại (OPEX/CAPEX)', 'Danh mục (xem Hệ thống > Quản lý danh mục)', 'Tháng ngân sách', 'Năm ngân sách', 'Mã công ty', 'Loại công ty (BRGGROUP/CTTV/Khác — tùy chọn, chỉ để đối chiếu)', 'Đơn vị'];
    const BUDGET2_XLSX_HEADER_KEYS = ['content', 'description', 'quantity', 'unitPrice', 'vatPercent', 'budgetType', 'itemCategory', 'budgetMonth', 'budgetYear', 'companyCode', 'companyType', 'orgUnitName'];
    function downloadBudget2Template() {
      const thisYear = new Date().getFullYear();
      const thisMonth = new Date().getMonth() + 1;
      downloadXlsxFile('mau_ngan_sach.xlsx', BUDGET2_XLSX_HEADER_LABELS, [
        ['Mua laptop Dell cho phòng KD', 'Laptop Dell Latitude 5440', 5, 20000000, 10, 'OPEX', 'Phần cứng', thisMonth, thisYear, 'TA', 'BRGGROUP', 'Phòng Kinh doanh'],
        ['Ngân sách CAPEX Quý 1', '', 1, 200000000, 0, 'CAPEX', 'Hệ thống', thisMonth, thisYear, '', '', '']
      ]);
    }
    async function importBudget2Xlsx(e, stage) {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const rows = await readXlsxRows(file, BUDGET2_XLSX_HEADER_KEYS, BUDGET2_XLSX_HEADER_LABELS);
        let result = await apiFetch('/api/budget2/import', { method: 'POST', body: JSON.stringify({ stage, rows }) });
        if (result.needsConfirmation) {
          const duplicateAction = await resolveXlsxDuplicateAction(result.duplicateCount, result.duplicateLabels);
          if (!duplicateAction) { e.target.value = ''; return; }
          result = await apiFetch('/api/budget2/import', { method: 'POST', body: JSON.stringify({ stage, rows, duplicateAction }) });
        }
        showToast(`Đã lưu nháp ${result.created} dòng ngân sách mới (chưa gửi phê duyệt), cập nhật ${result.updated || 0}${result.skipped ? `, bỏ qua ${result.skipped} dòng trùng` : ''}.`, 'success');
        reportImportErrors(result.errors);
        budget2DB.loaded = false;
        await loadBudget2BootstrapData();
        if (stage === 'PROPOSED') renderBudget2ProposedTable(); else renderBudget2ApprovedTable();
      } catch (err) {
        showToast(err.message || 'Không thể nhập file Excel.', 'danger');
      }
      e.target.value = '';
    }
    function exportBudget2Xlsx(stage) {
      const rows = budget2DB.lines.filter(l => l.stage === stage).sort((a, b) => a.id - b.id);
      const header = ['STT', 'Nội dung', 'Mô tả', 'Số lượng', 'Đơn giá', 'VAT (%)', 'Thành tiền', 'Loại', 'Danh mục', 'Tháng ngân sách', 'Năm ngân sách', 'Công ty', 'Loại công ty', 'Khối/Ban/Phòng', 'Ghi chú'];
      if (stage === 'APPROVED') header.push('Trạng thái');
      const statusLabel = { DRAFT: 'Nháp', SUBMITTED: 'Chờ duyệt', APPROVED: 'Đã duyệt', REJECTED: 'Từ chối' };
      const data = rows.map((l, i) => {
        const companyType = budget2CompanyType(l.companyId);
        const row = [i + 1, l.content, l.description || '', l.quantity, l.unitPrice, l.vatPercent, l.totalAmount, l.budgetType, budget2CategoryLabel(l.itemCategory) || '', l.budgetMonth, l.budgetYear, budget2CompanyName(l.companyId), companyType ? (BUDGET2_COMPANY_TYPE_LABELS[companyType] || companyType) : '', budget2OrgUnitName(l.orgUnitId), l.note || ''];
        if (stage === 'APPROVED') row.push(statusLabel[l.status] || l.status);
        return row;
      });
      const filename = stage === 'PROPOSED' ? 'ngan_sach_de_xuat.xlsx' : 'ngan_sach_phe_duyet.xlsx';
      downloadXlsxFile(filename, header, data);
    }
    // Ngân sách sử dụng KHÔNG nhập/tạo qua file (mục cha tự sinh khi duyệt Phê
    // duyệt, mục con thêm tay từng lần dùng thật) nên chỉ có Xuất — không có
    // Tải mẫu/Nhập như Đề xuất/Phê duyệt. Xuất PHẲNG từng mục con (1 dòng/lần
    // sử dụng thật), kèm đầy đủ thông tin mục cha (Công ty/Loại công ty/Ngân
    // sách được duyệt) lặp lại trên mỗi dòng con của nó — dễ lọc/pivot trong
    // Excel hơn là giữ cấu trúc cha-con lồng nhau.
    function exportBudget2UsedXlsx() {
      const parents = budget2DB.lines.filter(l => l.stage === 'USED' && !l.parentId).sort((a, b) => a.id - b.id);
      const header = ['STT', 'Nội dung', 'Mô tả mục sử dụng', 'Số lượng', 'Đơn giá', 'VAT (%)', 'Thành tiền', 'Loại', 'Tháng mua thực tế', 'Lý do tái phân bổ', 'Ghi chú', 'Công ty', 'Loại công ty', 'Khối/Ban/Phòng', 'Ngân sách được duyệt (mục cha)'];
      const data = [];
      let stt = 1;
      parents.forEach(p => {
        const companyType = budget2CompanyType(p.companyId);
        const companyTypeLabel = companyType ? (BUDGET2_COMPANY_TYPE_LABELS[companyType] || companyType) : '';
        const children = budget2DB.lines.filter(l => l.parentId === p.id).sort((a, b) => a.id - b.id);
        if (children.length === 0) {
          data.push([stt++, p.content, '(chưa có mục sử dụng con)', '', '', '', '', '', '', '', '', budget2CompanyName(p.companyId), companyTypeLabel, budget2OrgUnitName(p.orgUnitId), p.totalAmount]);
          return;
        }
        children.forEach(c => {
          data.push([stt++, p.content, c.description || c.content, c.quantity, c.unitPrice, c.vatPercent, c.totalAmount, c.budgetType, c.purchaseMonth || '', c.reallocationReason || '', c.note || '', budget2CompanyName(p.companyId), companyTypeLabel, budget2OrgUnitName(p.orgUnitId), p.totalAmount]);
        });
      });
      downloadXlsxFile('ngan_sach_su_dung.xlsx', header, data);
    }

    // --- Bộ lọc + nhóm theo Năm + phân trang + chọn nhiều-xóa nhiều, dùng
    // chung cho cả 3 tab Đề xuất/Phê duyệt/Sử dụng (mỗi tab 1 bộ state riêng
    // theo key 'propose'/'approved'/'used'). Ngân sách lập theo năm nên số
    // dòng dồn lại rất dài nếu không nhóm/phân trang — nhóm theo năm (mỗi năm 1
    // tab) rồi phân trang RIÊNG trong từng năm, vì số dòng/năm mới là con số
    // người dùng thực sự cần duyệt qua, không phải tổng số dòng toàn bộ lịch sử.
    // (Số dòng/trang tùy chọn) Trước đây cố định 10 dòng/trang, danh sách dài
    // (VD năm nhiều dòng) phải bấm qua hàng chục trang mới xem hết — nay cho
    // chọn 10/50/100/150/200, lưu riêng theo từng tab (key) vì mỗi tab có khối
    // lượng dòng khác nhau. Đổi số dòng/trang thì RESET về trang 1 của MỌI
    // năm đang xem trong tab đó (budget2PageState[key] = {}) — tránh tình
    // huống đang ở trang 15 (cỡ 10 dòng/trang) rồi đổi sang 200 dòng/trang,
    // lúc đó trang 15 không còn tồn tại nữa.
    const BUDGET2_PAGE_SIZE_OPTIONS = [10, 50, 100, 150, 200];
    const budget2PageSizeState = { propose: 10, approved: 10, used: 10 };
    const budget2FilterState = {
      propose: { year: '', type: '', category: '', orgUnit: '', q: '', status: '', link: '' },
      approved: { year: '', type: '', category: '', orgUnit: '', q: '', status: '', link: '' },
      used: { year: '', type: '', category: '', orgUnit: '', q: '', status: '', link: '' }
    };
    const budget2PageState = { propose: {}, approved: {}, used: {} };
    const budget2SelectedIds = { propose: new Set(), approved: new Set(), used: new Set() };

    function budget2ApplyFilters(rows, key) {
      const f = budget2FilterState[key];
      const q = f.q.trim().toLowerCase();
      // Tab Sử dụng không có khái niệm status (Nháp/Chờ duyệt/Đã duyệt/Từ
      // chối — mục cha ở đây luôn đã APPROVED) mà lọc theo usageStatus (Chưa
      // sử dụng/Sử dụng từng phần/Đã sử dụng) — xem budget2RenderFilterBar().
      const statusField = key === 'used' ? 'usageStatus' : 'status';
      return rows.filter(l =>
        (!f.year || String(l.budgetYear) === f.year) &&
        (!f.type || l.budgetType === f.type) &&
        (!f.category || l.itemCategory === f.category) &&
        (!f.orgUnit || String(l.orgUnitId) === f.orgUnit) &&
        (!f.status || l[statusField] === f.status) &&
        (!f.link || budget2LinkStatus(l) === f.link) &&
        (!q || l.content.toLowerCase().includes(q))
      );
    }
    function budget2GroupByYear(rows) {
      const map = new Map();
      rows.forEach(l => { const y = l.budgetYear || 0; if (!map.has(y)) map.set(y, []); map.get(y).push(l); });
      return [...map.entries()].sort((a, b) => b[0] - a[0]);
    }
    // Mỗi Năm là 1 tab ngang, chỉ hiện đúng năm đang chọn — trước đây xếp chồng
    // mọi năm theo chiều dọc rồi gấp/mở từng khối nên trang kéo rất dài. Năm
    // đang chọn không còn trong kết quả lọc thì tự về năm mới nhất.
    const budget2ActiveYear = { propose: null, approved: null, used: null };
    function budget2PickActiveYear(key, allYearRows) {
      const group = allYearRows.find(([year]) => year === budget2ActiveYear[key]) || allYearRows[0];
      budget2ActiveYear[key] = group[0];
      return group;
    }
    function budget2YearTabsHtml(key, allYearRows, unit) {
      return `<div class="subtab-bar subtab-bar-nested mb-2">${allYearRows.map(([year, rows]) =>
        `<button type="button" ${dc('onBudget2YearTabClick', key, year)} class="nav-tab ${year === budget2ActiveYear[key] ? 'active' : ''}">📅 Năm ${year || '(chưa gán)'} <span class="font-normal">(${rows.length} ${unit})</span></button>`).join('')}</div>`;
    }
    function onBudget2YearTabClick(key, year) {
      budget2ActiveYear[key] = year;
      budget2RerenderTable(key);
    }
    // Sinh HTML: tab "Năm YYYY" + phân trang riêng — rowsHtmlFn(pageRows, startIdx) trả về chuỗi <tr> của trang hiện tại.
    function budget2RenderYearGroups(key, allYearRows, colCount, rowsHtmlFn, theadHtml, footerHtmlFn) {
      if (!allYearRows.length) return `<div class="text-xs text-gray-400 italic p-4 border rounded">Không có dòng nào khớp bộ lọc.</div>`;
      const pageSize = budget2PageSizeState[key] || 10;
      return [budget2PickActiveYear(key, allYearRows)].map(([year, rows]) => {
        const pageState = budget2PageState[key];
        const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
        if (!pageState[year] || pageState[year] > totalPages) pageState[year] = 1;
        const page = pageState[year];
        const start = (page - 1) * pageSize;
        const pageRows = rows.slice(start, start + pageSize);
        let pagBtns = '';
        for (let p = 1; p <= totalPages; p++) {
          pagBtns += `<button ${dc('onBudget2PageChange', key, year, p)} class="text-[11px] font-bold px-2.5 py-1 rounded border ${p === page ? 'bg-blue-600 border-blue-600 text-white' : 'bg-white text-gray-700'}">${p}</button>`;
        }
        return `${budget2YearTabsHtml(key, allYearRows, 'dòng')}<div class="border rounded mb-3 overflow-hidden">
          <div>
            <div class="overflow-x-auto">
              <table class="w-full text-xs border-collapse">
                ${theadHtml}
                <tbody>${rowsHtmlFn(pageRows, start)}</tbody>
                ${footerHtmlFn ? `<tfoot>${footerHtmlFn(rows)}</tfoot>` : ''}
              </table>
            </div>
            ${totalPages > 1 ? `<div class="flex justify-center gap-1 py-2 bg-gray-50">${pagBtns}</div>` : ''}
          </div>
        </div>`;
      }).join('');
    }
    function onBudget2PageChange(key, year, page) {
      budget2PageState[key][year] = page;
      budget2RerenderTable(key);
    }
    // Gõ tìm theo nội dung re-render lại toàn bộ khối (kể cả chính ô input đó)
    // mỗi phím gõ — innerHTML thay mới sẽ làm ô input mất focus giữa chừng nếu
    // không tự khôi phục lại, gây trải nghiệm "gõ 1 chữ lại phải bấm lại vào ô".
    function budget2RerenderTable(key) {
      const active = document.activeElement;
      const wasSearchFocused = active && active.getAttribute && active.getAttribute('data-budget2-search') === key;
      const cursorPos = wasSearchFocused ? active.selectionStart : null;
      if (key === 'propose') renderBudget2ProposedTable();
      else if (key === 'approved') renderBudget2ApprovedTable();
      else renderBudget2UsedTable();
      if (wasSearchFocused) {
        const el = document.querySelector(`[data-budget2-search="${key}"]`);
        if (el) { el.focus(); el.setSelectionRange(cursorPos, cursorPos); }
      }
    }
    function onBudget2FilterFieldChange(key, field, value) {
      budget2FilterState[key][field] = value;
      budget2PageState[key] = {};
      budget2RerenderTable(key);
    }
    function clearBudget2Filters(key) {
      budget2FilterState[key] = { year: '', type: '', category: '', orgUnit: '', q: '', status: '', link: '' };
      budget2PageState[key] = {};
      budget2RerenderTable(key);
    }
    function onBudget2PageSizeChange(key, value) {
      budget2PageSizeState[key] = parseInt(value, 10) || 10;
      budget2PageState[key] = {};
      budget2RerenderTable(key);
    }
    function budget2RenderFilterBar(key) {
      const yearOptions = [...new Set(budget2DB.lines.map(l => l.budgetYear).filter(Boolean))].sort((a, b) => b - a);
      const orgUnitOptions = budget2DB.orgUnits.slice().sort((a, b) => a.name.localeCompare(b.name));
      const f = budget2FilterState[key];
      return `<div class="flex flex-wrap gap-2 items-end bg-gray-50 border rounded p-2.5 mb-2">
        <div><label class="block text-[10px] font-bold text-gray-500 uppercase mb-0.5">Năm</label>
          <select ${dchg('onBudget2FilterFieldChange', key, 'year', LIVE_VALUE)} class="border p-1.5 rounded text-xs bg-white">
            <option value="">Tất cả</option>
            ${yearOptions.map(y => `<option value="${y}" ${f.year === String(y) ? 'selected' : ''}>${y}</option>`).join('')}
          </select></div>
        <div><label class="block text-[10px] font-bold text-gray-500 uppercase mb-0.5">Loại ngân sách</label>
          <select ${dchg('onBudget2FilterFieldChange', key, 'type', LIVE_VALUE)} class="border p-1.5 rounded text-xs bg-white">
            <option value="">Tất cả</option>
            <option value="OPEX" ${f.type === 'OPEX' ? 'selected' : ''}>OPEX</option>
            <option value="CAPEX" ${f.type === 'CAPEX' ? 'selected' : ''}>CAPEX</option>
          </select></div>
        <div><label class="block text-[10px] font-bold text-gray-500 uppercase mb-0.5">Danh mục</label>
          <select ${dchg('onBudget2FilterFieldChange', key, 'category', LIVE_VALUE)} class="border p-1.5 rounded text-xs bg-white">
            <option value="">Tất cả</option>
            ${budget2DB.categories.map(c => `<option value="${c.code}" ${f.category === c.code ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('')}
          </select></div>
        <div><label class="block text-[10px] font-bold text-gray-500 uppercase mb-0.5">Khối/phòng ban</label>
          <select ${dchg('onBudget2FilterFieldChange', key, 'orgUnit', LIVE_VALUE)} class="border p-1.5 rounded text-xs bg-white">
            <option value="">Tất cả</option>
            ${orgUnitOptions.map(u => `<option value="${u.id}" ${f.orgUnit === String(u.id) ? 'selected' : ''}>${escapeHtml(u.name)}</option>`).join('')}
          </select></div>
        <div><label class="block text-[10px] font-bold text-gray-500 uppercase mb-0.5">Trạng thái</label>
          <select ${dchg('onBudget2FilterFieldChange', key, 'status', LIVE_VALUE)} class="border p-1.5 rounded text-xs bg-white">
            <option value="">Tất cả</option>
            ${key === 'used' ? `
              <option value="NOT_USED" ${f.status === 'NOT_USED' ? 'selected' : ''}>Chưa sử dụng</option>
              <option value="PARTIALLY_USED" ${f.status === 'PARTIALLY_USED' ? 'selected' : ''}>Sử dụng từng phần</option>
              <option value="USED" ${f.status === 'USED' ? 'selected' : ''}>Đã sử dụng</option>
            ` : `
              <option value="DRAFT" ${f.status === 'DRAFT' ? 'selected' : ''}>Nháp</option>
              <option value="SUBMITTED" ${f.status === 'SUBMITTED' ? 'selected' : ''}>Chờ duyệt</option>
              <option value="APPROVED" ${f.status === 'APPROVED' ? 'selected' : ''}>Đã duyệt</option>
              <option value="REJECTED" ${f.status === 'REJECTED' ? 'selected' : ''}>Từ chối</option>
            `}
          </select></div>
        ${key !== 'used' ? `<div><label class="block text-[10px] font-bold text-gray-500 uppercase mb-0.5">Liên kết</label>
          <select ${dchg('onBudget2FilterFieldChange', key, 'link', LIVE_VALUE)} class="border p-1.5 rounded text-xs bg-white">
            <option value="">Tất cả</option>
            <option value="LINKED" ${f.link === 'LINKED' ? 'selected' : ''}>Đã liên kết</option>
            <option value="UNLINKED" ${f.link === 'UNLINKED' ? 'selected' : ''}>Chưa liên kết</option>
            <option value="NA" ${f.link === 'NA' ? 'selected' : ''}>Không phải liên kết</option>
          </select></div>` : ''}
        <div class="flex-1 min-w-[160px]"><label class="block text-[10px] font-bold text-gray-500 uppercase mb-0.5">Nội dung</label>
          <input ${din('onBudget2FilterFieldChange', key, 'q', LIVE_VALUE)} data-budget2-search="${key}" type="search" value="${escapeHtml(f.q)}" placeholder="Tìm theo nội dung…" class="w-full border p-1.5 rounded text-xs bg-white"></div>
        <div><label class="block text-[10px] font-bold text-gray-500 uppercase mb-0.5">Dòng/trang</label>
          <select ${dchg('onBudget2PageSizeChange', key, LIVE_VALUE)} class="border p-1.5 rounded text-xs bg-white">
            ${BUDGET2_PAGE_SIZE_OPTIONS.map(n => `<option value="${n}" ${(budget2PageSizeState[key] || 10) === n ? 'selected' : ''}>${n}</option>`).join('')}
          </select></div>
        <button ${dc('clearBudget2Filters', key)} class="text-xs font-bold text-gray-600 bg-white border px-3 py-1.5 rounded">✕ Xóa lọc</button>
        <span id="budget2BulkBar_${key}" class="ml-auto"></span>
      </div>`;
    }
    // Duyệt/Từ chối hàng loạt chỉ áp dụng tab Đề xuất + Phê duyệt (dòng còn
    // "Chờ duyệt") — tab Sử dụng không có bước duyệt nên không có 2 nút này.
    const BUDGET2_BULK_DECIDE_ENDPOINTS = {
      propose: { approve: 'approve-proposal', reject: 'reject-proposal' },
      approved: { approve: 'approve', reject: 'reject' }
    };
    const BUDGET2_BULK_SUPPLEMENT_ENDPOINTS = {
      propose: 'request-supplement-proposal',
      approved: 'request-supplement'
    };
    const BUDGET2_BULK_SUBMIT_ENDPOINTS = {
      propose: 'submit-proposal',
      approved: 'submit'
    };
    function budget2RenderBulkBar(key) {
      const el = document.getElementById(`budget2BulkBar_${key}`);
      if (!el) return;
      const isAdmin = !!(currentUser && currentUser.perms && currentUser.perms.admin);
      const canDecide = !!(currentUser && currentUser.perms && (currentUser.perms.admin || currentUser.perms.budgetApprover)) && BUDGET2_BULK_DECIDE_ENDPOINTS[key];
      const selectedIds = [...budget2SelectedIds[key]];
      const count = selectedIds.length;
      if (count === 0) { el.innerHTML = ''; return; }
      let buttons = '';
      const draftCount = selectedIds.filter(id => {
        const l = budget2DB.lines.find(x => x.id === id);
        return l && l.status === 'DRAFT';
      }).length;
      if (draftCount > 0) {
        buttons += `<button ${dc('bulkSubmitBudget2Lines', key)} class="text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 px-3 py-1.5 rounded">🚀 Gửi phê duyệt đã chọn (${draftCount})</button>`;
      }
      if (canDecide) {
        const pendingCount = selectedIds.filter(id => {
          const l = budget2DB.lines.find(x => x.id === id);
          return l && l.status === 'SUBMITTED';
        }).length;
        if (pendingCount > 0) {
          buttons += `<button ${dc('bulkDecideBudget2Lines', key, 'approve')} class="text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 px-3 py-1.5 rounded">✅ Duyệt đã chọn (${pendingCount})</button>`;
          buttons += `<button ${dc('bulkDecideBudget2Lines', key, 'reject')} class="text-xs font-bold text-white bg-amber-600 hover:bg-amber-700 px-3 py-1.5 rounded">❌ Từ chối đã chọn (${pendingCount})</button>`;
          buttons += `<button ${dc('bulkRequestBudget2Supplement', key)} class="text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 px-3 py-1.5 rounded">📋 Y/c bổ sung đã chọn (${pendingCount})</button>`;
        }
      }
      // (Chuyển sang Phê duyệt) chỉ tính đề xuất ĐÃ DUYỆT và CHƯA có bản sao
      // nào ở Phê duyệt (source_line_id trỏ về nó) — xem budget2ProposalTransferred.
      if (key === 'propose') {
        const transferableCount = selectedIds.filter(id => {
          const l = budget2DB.lines.find(x => x.id === id);
          return l && l.status === 'APPROVED' && !budget2ProposalTransferred(id);
        }).length;
        if (transferableCount > 0) {
          buttons += `<button ${dc('bulkTransferBudget2ToApproved')} class="text-xs font-bold text-white bg-indigo-600 hover:bg-indigo-700 px-3 py-1.5 rounded">📤 Chuyển sang Phê duyệt (${transferableCount})</button>`;
        }
      }
      // (Chuyển sang Sử dụng) chỉ tính dòng Phê duyệt ĐÃ DUYỆT — mỗi dòng đã
      // duyệt luôn có sẵn 1 "mục cha" Sử dụng tự sinh (xem POST .../approve),
      // ghi nhận thêm 1 lần sử dụng thực tế dưới mục cha đó qua POST
      // .../lines/:id/children đã có sẵn — không cần API mới. Đúng 1 dòng
      // được chọn: mở modal cho sửa Số lượng/Đơn giá trước khi lưu; từ 2 dòng
      // trở lên: copy y nguyên (không hỏi sửa từng dòng).
      if (key === 'approved') {
        const usableIds = selectedIds.filter(id => {
          const l = budget2DB.lines.find(x => x.id === id);
          return l && l.status === 'APPROVED';
        });
        if (usableIds.length > 0) {
          buttons += `<button ${dc('transferBudget2ToUsed')} class="text-xs font-bold text-white bg-indigo-600 hover:bg-indigo-700 px-3 py-1.5 rounded">📤 Chuyển sang Sử dụng (${usableIds.length})</button>`;
        }
      }
      if (isAdmin) {
        buttons += `<button ${dc('bulkDeleteBudget2Lines', key)} class="text-xs font-bold text-white bg-red-600 hover:bg-red-700 px-3 py-1.5 rounded">🗑️ Xóa đã chọn (${count})</button>`;
      }
      el.innerHTML = buttons;
    }
    async function bulkSubmitBudget2Lines(key) {
      const endpoint = BUDGET2_BULK_SUBMIT_ENDPOINTS[key];
      if (!endpoint) return;
      const ids = [...budget2SelectedIds[key]].filter(id => {
        const l = budget2DB.lines.find(x => x.id === id);
        return l && l.status === 'DRAFT';
      });
      if (!ids.length) return;
      if (!confirm(`Gửi phê duyệt ${ids.length} dòng nháp đã chọn? Sau khi gửi sẽ không tự sửa được nữa (trừ khi người phê duyệt yêu cầu bổ sung).`)) return;
      let okCount = 0;
      const failMsgs = [];
      for (const id of ids) {
        try {
          await apiFetch(`/api/budget2/lines/${id}/${endpoint}`, { method: 'POST' });
          okCount++;
        } catch (err) {
          failMsgs.push(`#${id}: ${err.message}`);
        }
      }
      budget2SelectedIds[key].clear();
      budget2DB.loaded = false;
      await loadBudget2BootstrapData();
      renderBudget2ProposedTable();
      renderBudget2ApprovedTable();
      renderBudget2UsedTable();
      if (failMsgs.length) {
        showToast(`Đã gửi phê duyệt ${okCount}/${ids.length} dòng — ${failMsgs.length} dòng lỗi: ${failMsgs.join('; ')}`, okCount ? 'warning' : 'danger');
      } else {
        showToast(`Đã gửi phê duyệt ${okCount} dòng.`, 'success');
      }
    }
    async function bulkRequestBudget2Supplement(key) {
      const endpoint = BUDGET2_BULK_SUPPLEMENT_ENDPOINTS[key];
      if (!endpoint) return;
      const ids = [...budget2SelectedIds[key]].filter(id => {
        const l = budget2DB.lines.find(x => x.id === id);
        return l && l.status === 'SUBMITTED';
      });
      if (!ids.length) return;
      const reason = await showPrompt({
        title: 'Yêu cầu bổ sung thông tin (hàng loạt)',
        message: `Nhập nội dung cần người tạo bổ sung/sửa lại — áp dụng chung cho cả ${ids.length} dòng đã chọn. Mỗi dòng sẽ được mở khóa sửa đúng 1 lần cho tới khi người tạo lưu lại.`,
        placeholder: 'VD: Bổ sung báo giá của nhà cung cấp...',
        required: true
      });
      if (reason === null) return;
      let okCount = 0;
      const failMsgs = [];
      for (const id of ids) {
        try {
          await apiFetch(`/api/budget2/lines/${id}/${endpoint}`, { method: 'POST', body: JSON.stringify({ reason: reason.trim() }) });
          okCount++;
        } catch (err) {
          failMsgs.push(`#${id}: ${err.message}`);
        }
      }
      budget2SelectedIds[key].clear();
      budget2DB.loaded = false;
      await loadBudget2BootstrapData();
      renderBudget2ProposedTable();
      renderBudget2ApprovedTable();
      renderBudget2UsedTable();
      if (failMsgs.length) {
        showToast(`Đã yêu cầu bổ sung ${okCount}/${ids.length} dòng — ${failMsgs.length} dòng lỗi: ${failMsgs.join('; ')}`, okCount ? 'warning' : 'danger');
      } else {
        showToast(`Đã gửi yêu cầu bổ sung cho ${okCount} dòng.`, 'success');
      }
    }
    async function bulkDecideBudget2Lines(key, decision) {
      const endpointMap = BUDGET2_BULK_DECIDE_ENDPOINTS[key];
      if (!endpointMap) return;
      const ids = [...budget2SelectedIds[key]].filter(id => {
        const l = budget2DB.lines.find(x => x.id === id);
        return l && l.status === 'SUBMITTED';
      });
      if (!ids.length) return;
      const verb = decision === 'approve' ? 'Duyệt' : 'Từ chối';
      if (!confirm(`${verb} ${ids.length} dòng đang chờ duyệt đã chọn?`)) return;
      let okCount = 0;
      const failMsgs = [];
      for (const id of ids) {
        try {
          await apiFetch(`/api/budget2/lines/${id}/${endpointMap[decision]}`, { method: 'POST' });
          okCount++;
        } catch (err) {
          failMsgs.push(`#${id}: ${err.message}`);
        }
      }
      budget2SelectedIds[key].clear();
      budget2DB.loaded = false;
      await loadBudget2BootstrapData();
      renderBudget2ProposedTable();
      renderBudget2ApprovedTable();
      renderBudget2UsedTable();
      if (failMsgs.length) {
        showToast(`Đã ${verb.toLowerCase()} ${okCount}/${ids.length} dòng — ${failMsgs.length} dòng lỗi: ${failMsgs.join('; ')}`, okCount ? 'warning' : 'danger');
      } else {
        showToast(`Đã ${verb.toLowerCase()} ${okCount} dòng.`, 'success');
      }
    }
    // --- Chuyển đề xuất (đã duyệt) sang Phê duyệt — xem chú thích đầy đủ ở
    // POST /api/budget2/lines/:id/transfer-to-approved. Luôn copy y nguyên,
    // không hỏi sửa (khác hẳn "Chuyển sang Sử dụng" bên dưới). ---
    async function bulkTransferBudget2ToApproved() {
      const ids = [...budget2SelectedIds.propose].filter(id => {
        const l = budget2DB.lines.find(x => x.id === id);
        return l && l.status === 'APPROVED' && !budget2ProposalTransferred(id);
      });
      if (!ids.length) return;
      if (!confirm(`Chuyển ${ids.length} đề xuất đã chọn sang Phê duyệt? Sẽ tạo dòng mới ở Phê duyệt (vào thẳng hàng chờ duyệt), đề xuất gốc giữ nguyên.`)) return;
      let okCount = 0;
      const failMsgs = [];
      for (const id of ids) {
        try {
          await apiFetch(`/api/budget2/lines/${id}/transfer-to-approved`, { method: 'POST' });
          okCount++;
        } catch (err) {
          failMsgs.push(`#${id}: ${err.message}`);
        }
      }
      budget2SelectedIds.propose.clear();
      budget2DB.loaded = false;
      await loadBudget2BootstrapData();
      renderBudget2ProposedTable();
      renderBudget2ApprovedTable();
      if (failMsgs.length) {
        showToast(`Đã chuyển ${okCount}/${ids.length} dòng sang Phê duyệt — ${failMsgs.length} dòng lỗi: ${failMsgs.join('; ')}`, okCount ? 'warning' : 'danger');
      } else {
        showToast(`Đã chuyển ${okCount} dòng sang Phê duyệt.`, 'success');
      }
    }
    // --- Chuyển dòng Phê duyệt (đã duyệt) sang Sử dụng — ghi nhận 1 lần sử
    // dụng thực tế dưới đúng "mục cha" Sử dụng đã tự sinh sẵn khi duyệt (xem
    // POST /api/budget2/lines/:id/approve), qua API "Thêm mục sử dụng con" đã
    // có sẵn (POST /api/budget2/lines/:parentId/children) — không cần API
    // mới. Chọn đúng 1 dòng: mở modal cho sửa Số lượng/Đơn giá thực tế trước
    // khi lưu. Từ 2 dòng trở lên: copy y nguyên số lượng/đơn giá đã duyệt,
    // không hỏi sửa từng dòng (không có ý nghĩa khi giá trị khác nhau/dòng). ---
    function budget2UsedParentOf(approvedId) {
      return budget2DB.lines.find(x => x.stage === 'USED' && !x.parentId && x.sourceLineId === approvedId);
    }
    async function transferBudget2ToUsed() {
      const ids = [...budget2SelectedIds.approved].filter(id => {
        const l = budget2DB.lines.find(x => x.id === id);
        return l && l.status === 'APPROVED';
      });
      if (!ids.length) return;
      if (ids.length === 1) {
        const parent = budget2UsedParentOf(ids[0]);
        if (!parent) { showToast('Không tìm thấy mục Sử dụng tương ứng cho dòng này.', 'danger'); return; }
        const approvedLine = budget2DB.lines.find(x => x.id === ids[0]);
        openBudget2ChildModal(parent.id);
        // Ghi đè giá trị mặc định (1/0) của modal thêm mới bằng đúng số lượng/
        // đơn giá/VAT đã duyệt — điểm khác biệt so với bấm "+ Mục con" bình
        // thường ở tab Sử dụng (vốn để trống cho người dùng tự nhập từ đầu).
        document.getElementById('budget2ChildQuantity').value = approvedLine.quantity;
        document.getElementById('budget2ChildUnitPrice').value = digitsToThousands(String(approvedLine.unitPrice));
        document.getElementById('budget2ChildVat').value = approvedLine.vatPercent;
        // Bỏ chọn ngay dòng này — nếu không, lỡ bấm "Chuyển sang Sử dụng" lần
        // nữa cho dòng khác (chọn thêm rồi bấm hàng loạt) sẽ vô tình ghi nhận
        // sử dụng TRÙNG thêm 1 lần nữa cho dòng đã xử lý ở đây, dù modal có
        // đóng lại mà không lưu (Hủy) hay không.
        budget2SelectedIds.approved.delete(ids[0]);
        renderBudget2ApprovedTable();
        return;
      }
      if (!confirm(`Chuyển ${ids.length} dòng đã chọn sang Sử dụng? Mỗi dòng ghi nhận 1 lần sử dụng thực tế đúng bằng số lượng/đơn giá đã duyệt (tháng mua = tháng hiện tại). Muốn sửa lại số lượng/đơn giá, hãy chọn từng dòng riêng lẻ.`)) return;
      const purchaseMonth = new Date().getMonth() + 1;
      let okCount = 0;
      const failMsgs = [];
      for (const id of ids) {
        const line = budget2DB.lines.find(x => x.id === id);
        const parent = budget2UsedParentOf(id);
        if (!parent) { failMsgs.push(`#${id}: không tìm thấy mục Sử dụng tương ứng`); continue; }
        try {
          await apiFetch(`/api/budget2/lines/${parent.id}/children`, {
            method: 'POST',
            body: JSON.stringify({
              description: line.description || '',
              quantity: line.quantity,
              unitPrice: line.unitPrice,
              vatPercent: line.vatPercent,
              budgetType: line.budgetType,
              purchaseMonth,
              note: ''
            })
          });
          okCount++;
        } catch (err) {
          failMsgs.push(`#${id}: ${err.message}`);
        }
      }
      budget2SelectedIds.approved.clear();
      budget2DB.loaded = false;
      await loadBudget2BootstrapData();
      renderBudget2ApprovedTable();
      renderBudget2UsedTable();
      if (failMsgs.length) {
        showToast(`Đã chuyển ${okCount}/${ids.length} dòng sang Sử dụng — ${failMsgs.length} dòng lỗi: ${failMsgs.join('; ')}`, okCount ? 'warning' : 'danger');
      } else {
        showToast(`Đã chuyển ${okCount} dòng sang Sử dụng.`, 'success');
      }
    }
    function onBudget2RowCheckToggle(key, id, checked) {
      if (checked) budget2SelectedIds[key].add(id); else budget2SelectedIds[key].delete(id);
      budget2RenderBulkBar(key);
    }
    // "Chọn tất cả" chỉ tác động các dòng ĐANG HIỂN THỊ TRONG CÙNG BẢNG NĂM đó
    // (đúng trang/năm người dùng đang bấm) — mỗi khối "Năm YYYY" tự lặp lại
    // nguyên theadHtml (xem budget2RenderYearGroups) nên có 1 ô "chọn tất cả"
    // riêng cho từng năm; trước đây querySelectorAll quét toàn document nên
    // bấm chọn tất cả ở 1 năm lại âm thầm chọn luôn dòng của các năm khác.
    function onBudget2SelectAllToggle(key, checked, el) {
      const scope = (el && el.closest('table')) || document;
      scope.querySelectorAll(`[data-budget2-row-check="${key}"]`).forEach(cb => {
        cb.checked = checked;
        const id = Number(cb.getAttribute('data-id'));
        if (checked) budget2SelectedIds[key].add(id); else budget2SelectedIds[key].delete(id);
      });
      budget2RenderBulkBar(key);
    }
    async function bulkDeleteBudget2Lines(key) {
      const ids = [...budget2SelectedIds[key]];
      if (!ids.length) return;
      if (!confirm(`Xóa ${ids.length} dòng ngân sách đã chọn? Dòng nào bị chặn (VD đã có mục sử dụng con) sẽ được báo riêng, các dòng còn lại vẫn xóa bình thường.`)) return;
      let okCount = 0;
      const failMsgs = [];
      for (const id of ids) {
        try {
          await apiFetch(`/api/budget2/lines/${id}`, { method: 'DELETE' });
          okCount++;
        } catch (err) {
          failMsgs.push(`#${id}: ${err.message}`);
        }
      }
      budget2SelectedIds[key].clear();
      budget2DB.loaded = false;
      await loadBudget2BootstrapData();
      renderBudget2ProposedTable();
      renderBudget2ApprovedTable();
      renderBudget2UsedTable();
      if (failMsgs.length) {
        showToast(`Đã xóa ${okCount}/${ids.length} dòng — ${failMsgs.length} dòng bị chặn: ${failMsgs.join('; ')}`, okCount ? 'warning' : 'danger');
      } else {
        showToast(`Đã xóa ${okCount} dòng.`, 'success');
      }
    }

    // --- Sub-tab: Ngân sách đề xuất ---
    // Module này CHỈ giai đoạn Phê duyệt mới có bước duyệt/từ chối — Đề xuất
    // chỉ đơn thuần là danh sách gửi lên, không cần duyệt. Một đề xuất "đã gửi
    // sang Phê duyệt" khi có 1 dòng stage=APPROVED nào đó trỏ source_line_id
    // về nó (không phân biệt dòng đó đã được quyết định hay còn đang chờ).
    // (Tách biệt Đề xuất/Phê duyệt) Đề xuất không còn "Gửi duyệt" sang giai
    // đoạn khác — Duyệt/Từ chối đổi TRẠNG THÁI ngay trên dòng này, dòng ở lại
    // vĩnh viễn trong bảng Đề xuất. Chỉ còn sửa/xóa được khi "Chờ duyệt".
    function renderBudget2ProposedTable() {
      const container = document.getElementById('budget2ProposeContainer');
      if (!container) return;
      const isAdmin = !!(currentUser && currentUser.perms && currentUser.perms.admin);
      const allRows = budget2DB.lines.filter(l => l.stage === 'PROPOSED').sort((a, b) => b.id - a.id);
      const filtered = budget2ApplyFilters(allRows, 'propose');
      const grouped = budget2GroupByYear(filtered);
      const thead = `<thead><tr class="bg-gray-100 text-left">
        <th class="border p-2 w-8"><input type="checkbox" ${dchg('onBudget2SelectAllToggle', 'propose', LIVE_CHECKED, LIVE_EL)}></th>
        <th class="border p-2 w-10">STT</th>
        <th class="border p-2">Nội dung</th>
        <th class="border p-2">Mô tả</th>
        <th class="border p-2 text-right">SL</th>
        <th class="border p-2 text-right">Đơn giá</th>
        <th class="border p-2 text-right">VAT</th>
        <th class="border p-2 text-right">Thành tiền</th>
        <th class="border p-2 text-center">Loại</th>
        <th class="border p-2 text-center">Danh mục</th>
        <th class="border p-2 text-center">Liên kết</th>
        <th class="border p-2 text-center">Tháng</th>
        <th class="border p-2 text-center">Năm</th>
        <th class="border p-2">Công ty</th>
        <th class="border p-2 text-center">Loại công ty</th>
        <th class="border p-2">Khối/Ban/Phòng</th>
        <th class="border p-2">Ghi chú</th>
        <th class="border p-2 text-center">Trạng thái</th>
        <th class="border p-2 text-center w-32">Thao tác</th>
      </tr></thead>`;
      const rowsHtmlFn = (pageRows, startIdx) => pageRows.map((l, i) => {
        // (Khóa sửa khi đang chờ duyệt) Đề xuất mới gửi (SUBMITTED) chỉ Admin
        // sửa/bổ sung được, trừ khi người phê duyệt đã "Yêu cầu bổ sung"
        // (editRequested) — mở khóa đúng 1 lần cho người tạo. Xem chú thích
        // đầy đủ ở PUT /api/budget2/lines/:id (server.js).
        const canEditNow = isAdmin || l.status === 'DRAFT' || (l.status === 'SUBMITTED' && l.editRequested);
        // (Quyền Người duyệt — tách riêng khỏi Quản lý) Duyệt/Từ chối/Y.c bổ
        // sung giờ chỉ hiện cho Admin hoặc người có perms.budgetApprover —
        // budgetManager không tự động có quyền này nữa. Xem server.js
        // requireBudgetApproveOrAdmin.
        const canDecideNow = isAdmin || !!(currentUser && currentUser.perms && currentUser.perms.budgetApprover);
        // (Quyền "Tự phê duyệt ngân sách" — budgetSelfApprove) Quyền RIÊNG,
        // độc lập hoàn toàn với Admin/budgetApprover — PHẢI được cấp rõ ràng
        // mới tự Duyệt được ĐÚNG dòng do CHÍNH MÌNH tạo, kể cả Admin (xem
        // check tương ứng ở server.js, route approve-proposal). CHỈ áp dụng
        // cho hành động Duyệt — Từ chối/Yêu cầu bổ sung dòng của chính mình
        // vẫn luôn bị chặn như trước, không đổi.
        const canSelfApprove = !!(currentUser && currentUser.perms && currentUser.perms.budgetSelfApprove) && l.createdBy === (currentUser && currentUser.username);
        // Gọn lại: chỉ giữ Duyệt/Từ chối (tần suất cao nhất) hiện thẳng trên
        // dòng; Sửa/Bổ sung/Xóa gộp vào menu "⋮" — dùng chung cơ chế đã có
        // sẵn cho bảng Tài liệu (renderRowActionsMenu/toggleRowMenu).
        const menuItems = [
          canEditNow ? `<button ${dc('editBudget2LineFromMenu', 'PROPOSED', l.id)} class="block w-full text-left px-3 py-2 text-xs hover:bg-gray-100">✏️ Sửa</button>` : '',
          (canEditNow && l.status !== 'DRAFT') ? `<button ${dc('supplementBudget2LineFromMenu', 'PROPOSED', l.id)} class="block w-full text-left px-3 py-2 text-xs hover:bg-gray-100">📝 Bổ sung</button>` : '',
          // Chờ duyệt: chỉ Admin mới thấy nút Xóa (server cũng chặn xóa với
          // người không phải Admin) — đã duyệt/từ chối thì chỉ Admin còn
          // được sửa/bổ sung/xóa lại (VD lỡ nhập sai). Nháp: Admin xóa được
          // như mọi trạng thái khác (server không phân biệt).
          isAdmin ? `<button ${dc('deleteBudget2LineFromMenu', l.id)} class="block w-full text-left px-3 py-2 text-xs text-danger-700 hover:bg-danger-50">🗑️ Xóa</button>` : '',
          isAdmin ? `<button ${dc('openBudget2OwnerModal', 'PROPOSED', l.id)} class="block w-full text-left px-3 py-2 text-xs hover:bg-gray-100">👤 Đổi người phụ trách</button>` : ''
        ];
        const decidedNote = `<span class="text-gray-400 italic text-[11px] block">Đã xử lý${l.decidedBy ? ' bởi ' + escapeHtml(l.decidedBy) : ''}</span>`;
        const menuId = `rowMenu_propose_${l.id}`;
        let actions;
        if (l.status === 'DRAFT') {
          actions = `<div class="inline-flex items-center gap-1">
            <button ${dc('submitBudget2Proposal', l.id)} class="text-xs bg-blue-600 text-white px-2 h-7 rounded font-semibold shadow-sm hover:bg-blue-700 whitespace-nowrap" title="Gửi phê duyệt">🚀 Gửi phê duyệt</button>
            ${renderRowActionsMenu(menuId, menuItems)}
          </div>`;
        } else if (l.status === 'SUBMITTED' && (canDecideNow || canSelfApprove)) {
          actions = `<div class="inline-flex items-center gap-1">
            <button ${dc('approveBudget2Proposal', l.id)} class="text-xs bg-emerald-600 text-white px-2 h-7 rounded font-semibold shadow-sm hover:bg-emerald-700 whitespace-nowrap" title="Duyệt">✓ Duyệt</button>
            ${canDecideNow ? `
            <button ${dc('rejectBudget2Proposal', l.id)} class="text-xs bg-danger-600 text-white px-2 h-7 rounded font-semibold shadow-sm hover:bg-danger-700 whitespace-nowrap" title="Từ chối">✕ Từ chối</button>
            <button ${dc('requestBudget2ProposalSupplement', l.id)} class="text-xs bg-amber-500 text-white px-2 h-7 rounded font-semibold shadow-sm hover:bg-amber-600 whitespace-nowrap" title="Yêu cầu người tạo bổ sung/sửa lại">📋 Y/c bổ sung</button>` : ''}
            ${renderRowActionsMenu(menuId, menuItems)}
          </div>`;
        } else if (l.status === 'SUBMITTED') {
          actions = `<span class="text-gray-400 italic text-[11px] block">Chờ người duyệt xử lý</span>`;
        } else if (isAdmin) {
          actions = `<div class="inline-flex items-center gap-1">${decidedNote}${renderRowActionsMenu(menuId, menuItems)}</div>`;
        } else {
          actions = decidedNote;
        }
        return `<tr>
          <td class="border p-2 text-center"><input type="checkbox" data-budget2-row-check="propose" data-id="${l.id}" ${budget2SelectedIds.propose.has(l.id) ? 'checked' : ''} ${dchg('onBudget2RowCheckToggle', 'propose', l.id, LIVE_CHECKED)}></td>
          <td class="border p-2 text-center">${startIdx + i + 1}</td>
          <td class="border p-2">${escapeHtml(l.content)}</td>
          <td class="border p-2">${escapeHtml(l.description || '')}</td>
          <td class="border p-2 text-right">${l.quantity}</td>
          <td class="border p-2 text-right">${formatMoney(l.unitPrice)}</td>
          <td class="border p-2 text-right">${l.vatPercent}%</td>
          <td class="border p-2 text-right font-bold">${formatMoney(l.totalAmount)}</td>
          <td class="border p-2 text-center">${budget2TypeBadge(l.budgetType)}</td>
          <td class="border p-2 text-center">${budget2CategoryBadge(l.itemCategory)}</td>
          <td class="border p-2 text-center">${budget2LinkStatusBadge(l)}</td>
          <td class="border p-2 text-center">${l.budgetMonth || '—'}</td>
          <td class="border p-2 text-center">${l.budgetYear || '—'}</td>
          <td class="border p-2">${budget2CompanyCell(l)}</td>
          <td class="border p-2 text-center">${budget2CompanyTypeBadge(budget2CompanyType(l.companyId))}</td>
          <td class="border p-2">${budget2OrgUnitCell(l)}</td>
          <td class="border p-2">${escapeHtml(l.note || '')}</td>
          <td class="border p-2 text-center">${budget2StatusBadge(l.status)}${l.status === 'APPROVED' && budget2ProposalTransferred(l.id) ? '<br><span class="text-[10px] font-bold text-blue-700 bg-blue-100 px-2 py-0.5 rounded-full whitespace-nowrap mt-0.5 inline-block">✅ Đã chuyển sang Phê duyệt</span>' : ''}${budget2PeopleInfoHtml(l)}</td>
          <td class="border p-2 text-center whitespace-nowrap">${actions}</td>
        </tr>`;
      }).join('');
      container.innerHTML = budget2RenderFilterBar('propose')
        + (allRows.length ? budget2RenderYearGroups('propose', grouped, 19, rowsHtmlFn, thead) : '<div class="text-xs text-gray-400 italic p-4 border rounded">Chưa có đề xuất ngân sách nào.</div>');
      budget2RenderBulkBar('propose');
    }

    async function submitBudget2Proposal(id) {
      if (!confirm('Gửi phê duyệt đề xuất này? Sau khi gửi sẽ không tự sửa được nữa (trừ khi người phê duyệt yêu cầu bổ sung).')) return;
      try {
        await apiFetch(`/api/budget2/lines/${id}/submit-proposal`, { method: 'POST' });
        budget2DB.loaded = false;
        await loadBudget2BootstrapData();
        renderBudget2ProposedTable();
        showToast('Đã gửi phê duyệt.', 'success');
      } catch (err) { showToast(err.message, 'danger'); }
    }
    async function approveBudget2Proposal(id) {
      if (!confirm('Duyệt đề xuất này? Dòng vẫn ở lại tab Đề xuất, không sinh dòng nào ở tab Phê duyệt.')) return;
      try {
        await apiFetch(`/api/budget2/lines/${id}/approve-proposal`, { method: 'POST' });
        budget2DB.loaded = false;
        await loadBudget2BootstrapData();
        renderBudget2ProposedTable();
        showToast('Đã duyệt đề xuất.', 'success');
      } catch (err) { showToast(err.message, 'danger'); }
    }
    async function rejectBudget2Proposal(id) {
      if (!confirm('Từ chối đề xuất này?')) return;
      try {
        await apiFetch(`/api/budget2/lines/${id}/reject-proposal`, { method: 'POST' });
        budget2DB.loaded = false;
        await loadBudget2BootstrapData();
        renderBudget2ProposedTable();
        showToast('Đã từ chối đề xuất.', 'success');
      } catch (err) { showToast(err.message, 'danger'); }
    }
    // Người phê duyệt yêu cầu người tạo bổ sung/sửa lại — mở khóa PUT
    // /api/budget2/lines/:id đúng 1 lần (server tự khóa lại ngay sau khi họ
    // sửa xong). Trước đây người tạo sửa tự do 1 đề xuất đang chờ duyệt bất
    // cứ lúc nào, kể cả sau khi người phê duyệt đã bắt đầu xem xét — nay phải
    // có yêu cầu bổ sung rõ ràng từ người phê duyệt mới sửa được.
    async function requestBudget2ProposalSupplement(id) {
      const line = budget2DB.lines.find(l => l.id === id);
      if (!line) return;
      const reason = await showPrompt({
        title: 'Yêu cầu bổ sung thông tin',
        message: `Nhập nội dung cần người tạo đề xuất [${line.content}] bổ sung/sửa lại. Đề xuất sẽ được mở khóa sửa đúng 1 lần cho tới khi họ lưu lại.`,
        placeholder: 'VD: Bổ sung báo giá của nhà cung cấp...',
        required: true
      });
      if (reason === null) return;
      try {
        await apiFetch(`/api/budget2/lines/${id}/request-supplement-proposal`, { method: 'POST', body: JSON.stringify({ reason: reason.trim() }) });
        budget2DB.loaded = false;
        await loadBudget2BootstrapData();
        renderBudget2ProposedTable();
        showToast('Đã gửi yêu cầu bổ sung — đề xuất đã được mở khóa sửa cho người tạo.', 'success');
      } catch (err) { showToast(err.message, 'danger'); }
    }
    async function submitBudget2Line(id) {
      if (!confirm('Gửi phê duyệt dòng ngân sách này? Sau khi gửi sẽ không tự sửa được nữa (trừ khi người phê duyệt yêu cầu bổ sung).')) return;
      try {
        await apiFetch(`/api/budget2/lines/${id}/submit`, { method: 'POST' });
        budget2DB.loaded = false;
        await loadBudget2BootstrapData();
        renderBudget2ApprovedTable();
        showToast('Đã gửi phê duyệt.', 'success');
      } catch (err) { showToast(err.message, 'danger'); }
    }
    async function approveBudget2Line(id) {
      if (!confirm('Duyệt dòng ngân sách này? Hệ thống sẽ tự động sinh dòng Sử dụng tương ứng.')) return;
      try {
        await apiFetch(`/api/budget2/lines/${id}/approve`, { method: 'POST' });
        budget2DB.loaded = false;
        await loadBudget2BootstrapData();
        renderBudget2ApprovedTable();
        renderBudget2UsedTable();
        showToast('Đã duyệt.', 'success');
      } catch (err) { showToast(err.message, 'danger'); }
    }
    async function rejectBudget2Line(id) {
      if (!confirm('Từ chối dòng ngân sách này?')) return;
      try {
        await apiFetch(`/api/budget2/lines/${id}/reject`, { method: 'POST' });
        budget2DB.loaded = false;
        await loadBudget2BootstrapData();
        renderBudget2ApprovedTable();
        showToast('Đã từ chối.', 'success');
      } catch (err) { showToast(err.message, 'danger'); }
    }
    // Xem chú thích requestBudget2ProposalSupplement() ở trên — logic giống
    // hệt, áp dụng cho dòng ngân sách Phê duyệt thay vì Đề xuất.
    async function requestBudget2LineSupplement(id) {
      const line = budget2DB.lines.find(l => l.id === id);
      if (!line) return;
      const reason = await showPrompt({
        title: 'Yêu cầu bổ sung thông tin',
        message: `Nhập nội dung cần người tạo dòng ngân sách [${line.content}] bổ sung/sửa lại. Dòng sẽ được mở khóa sửa đúng 1 lần cho tới khi họ lưu lại.`,
        placeholder: 'VD: Bổ sung báo giá của nhà cung cấp...',
        required: true
      });
      if (reason === null) return;
      try {
        await apiFetch(`/api/budget2/lines/${id}/request-supplement`, { method: 'POST', body: JSON.stringify({ reason: reason.trim() }) });
        budget2DB.loaded = false;
        await loadBudget2BootstrapData();
        renderBudget2ApprovedTable();
        showToast('Đã gửi yêu cầu bổ sung — dòng đã được mở khóa sửa cho người tạo.', 'success');
      } catch (err) { showToast(err.message, 'danger'); }
    }
    async function deleteBudget2Line(id) {
      if (!confirm('Xóa dòng ngân sách này?')) return;
      try {
        await apiFetch(`/api/budget2/lines/${id}`, { method: 'DELETE' });
        budget2DB.loaded = false;
        await loadBudget2BootstrapData();
        renderBudget2ProposedTable();
        renderBudget2ApprovedTable();
        renderBudget2UsedTable();
        showToast('Đã xóa.', 'success');
      } catch (err) { showToast(err.message, 'danger'); }
    }

    // "Bổ sung" — thêm nhanh 1 dòng thông tin vào Ghi chú (VD người duyệt hỏi
    // thêm chi tiết trong lúc dòng còn Chờ duyệt) mà KHÔNG cần mở form Sửa đầy
    // đủ. Dùng lại nguyên endpoint Sửa hiện có (PUT /api/budget2/lines/:id),
    // chỉ đổi mỗi trường note — server không có endpoint "vá 1 trường" riêng
    // nên phải gửi kèm đầy đủ các trường bắt buộc khác, giữ nguyên giá trị cũ.
    const BUDGET2_NOTE_MAX_LEN = 500; // khớp cột note VARCHAR(500) trong schema.sql
    async function supplementBudget2LineNote(stage, id) {
      const line = budget2DB.lines.find(l => l.id === id);
      if (!line) return;
      const addition = await showPrompt({
        title: 'Bổ sung thông tin',
        message: `Nhập thông tin bổ sung cho dòng [${line.content}] — sẽ được thêm vào Ghi chú, không thay đổi số liệu khác của dòng.`,
        placeholder: 'Thông tin bổ sung...',
        required: true
      });
      if (addition === null) return;
      const stamp = `[${new Date().toLocaleString('vi-VN')} - ${currentUser.name}] ${addition.trim()}`;
      const newNote = line.note ? `${line.note}\n${stamp}` : stamp;
      if (newNote.length > BUDGET2_NOTE_MAX_LEN) {
        showToast(`Ghi chú đã gần đầy (tối đa ${BUDGET2_NOTE_MAX_LEN} ký tự) — không đủ chỗ để bổ sung thêm nội dung này. Hãy rút gọn lại.`, 'warning');
        return;
      }
      const body = {
        content: line.content, description: line.description, quantity: line.quantity, unitPrice: line.unitPrice,
        vatPercent: line.vatPercent, budgetType: line.budgetType, itemCategory: line.itemCategory,
        companyId: line.companyId, orgUnitId: line.orgUnitId, budgetYear: line.budgetYear, budgetMonth: line.budgetMonth,
        note: newNote
      };
      try {
        await apiFetch(`/api/budget2/lines/${id}`, { method: 'PUT', body: JSON.stringify(body) });
        budget2DB.loaded = false;
        await loadBudget2BootstrapData();
        if (stage === 'PROPOSED') renderBudget2ProposedTable(); else renderBudget2ApprovedTable();
        showToast('Đã bổ sung thông tin.', 'success');
      } catch (err) { showToast(err.message, 'danger'); }
    }
    // Bridge cho menu "⋮" — đóng menu trước khi mở modal/thực hiện thao tác chính.
    function editBudget2LineFromMenu(stage, id) { closeAllRowMenus(); openBudget2LineModal(stage, id); }
    function supplementBudget2LineFromMenu(stage, id) { closeAllRowMenus(); supplementBudget2LineNote(stage, id); }
    function deleteBudget2LineFromMenu(id) { closeAllRowMenus(); deleteBudget2Line(id); }

    // --- Modal: Đổi người phụ trách (created_by) — Admin only. Dùng khi
    // người nhập ban đầu đã nghỉ việc: gán lại để người khác trở thành chủ
    // sở hữu, sau này được quyền sửa khi đang Nháp/chờ bổ sung (xem PUT
    // /api/budget2/lines/:id ở server.js). ---
    function openBudget2OwnerModal(stage, id) {
      closeAllRowMenus();
      const line = budget2DB.lines.find(l => l.id === id);
      if (!line) return;
      document.getElementById('budget2OwnerStage').value = stage;
      document.getElementById('budget2OwnerLineId').value = id;
      document.getElementById('budget2OwnerContent').value = line.content || '';
      document.getElementById('budget2OwnerCurrent').value = line.createdBy || '(chưa có)';
      const sel = document.getElementById('budget2OwnerNewUser');
      sel.innerHTML = DB.users.filter(u => u.active !== false).map(u =>
        `<option value="${escapeHtml(u.username)}" ${u.username === line.createdBy ? 'selected' : ''}>${escapeHtml(u.name)} (${escapeHtml(u.username)})</option>`
      ).join('');
      openLicenseModal('budget2OwnerModal');
    }
    async function saveBudget2Owner() {
      const id = document.getElementById('budget2OwnerLineId').value;
      const stage = document.getElementById('budget2OwnerStage').value;
      const username = document.getElementById('budget2OwnerNewUser').value;
      if (!username) return showToast('Vui lòng chọn người phụ trách mới!', 'warning');
      try {
        await apiFetch(`/api/budget2/lines/${id}/owner`, { method: 'PUT', body: JSON.stringify({ username }) });
        closeLicenseModal('budget2OwnerModal');
        budget2DB.loaded = false;
        await loadBudget2BootstrapData();
        if (stage === 'PROPOSED') renderBudget2ProposedTable(); else renderBudget2ApprovedTable();
        showToast('Đã đổi người phụ trách.', 'success');
      } catch (err) { showToast(err.message, 'danger'); }
    }

    // --- Modal dùng chung: Thêm/sửa 1 dòng Đề xuất, hoặc thêm trực tiếp 1
    // dòng Phê duyệt (không qua đề xuất) ---
    function openBudget2LineModal(stage, editId) {
      document.getElementById('budget2LineModalStage').value = stage;
      document.getElementById('budget2LineEditId').value = editId || '';
      const companySel = document.getElementById('budget2LineCompany');
      companySel.innerHTML = '<option value="">-- Không chọn --</option>' + budget2DB.companies.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
      const categorySel = document.getElementById('budget2LineCategory');
      categorySel.innerHTML = budget2DB.categories.map(c => `<option value="${c.code}">${escapeHtml(c.name)}</option>`).join('');
      const line = editId ? budget2DB.lines.find(l => l.id === editId) : null;
      let title;
      if (!editId) {
        title = stage === 'PROPOSED' ? 'Thêm đề xuất ngân sách (lưu nháp)' : 'Thêm dòng ngân sách phê duyệt (lưu nháp)';
      } else if (line && line.status === 'DRAFT') {
        title = stage === 'PROPOSED' ? 'Sửa nháp đề xuất ngân sách' : 'Sửa nháp dòng ngân sách phê duyệt';
      } else if (line && line.status && line.status !== 'SUBMITTED') {
        // Admin sửa lại dòng đã duyệt/từ chối — ghi rõ trên tiêu đề để tránh
        // nhầm với việc sửa dòng đang chờ duyệt bình thường.
        title = `Sửa ${stage === 'PROPOSED' ? 'đề xuất' : 'dòng phê duyệt'} đã ${line.status === 'APPROVED' ? 'duyệt' : 'từ chối'} (Admin)`;
      } else {
        title = stage === 'PROPOSED' ? 'Sửa đề xuất ngân sách' : 'Sửa dòng ngân sách phê duyệt (chờ duyệt)';
      }
      document.getElementById('budget2LineModalTitle').textContent = title;
      document.getElementById('budget2LineContent').value = line ? line.content : '';
      document.getElementById('budget2LineDescription').value = line ? (line.description || '') : '';
      document.getElementById('budget2LineQuantity').value = line ? line.quantity : 1;
      document.getElementById('budget2LineUnitPrice').value = digitsToThousands(String(line ? line.unitPrice : 0));
      document.getElementById('budget2LineVat').value = line ? line.vatPercent : 0;
      document.getElementById('budget2LineType').value = line ? line.budgetType : 'OPEX';
      document.getElementById('budget2LineCategory').value = line ? (line.itemCategory || '') : (budget2DB.categories[0] ? budget2DB.categories[0].code : '');
      onBudget2LineCategoryChange(line ? line.softwareId : null);
      document.getElementById('budget2LineMonth').value = line ? line.budgetMonth : (new Date().getMonth() + 1);
      document.getElementById('budget2LineYear').value = line ? line.budgetYear : new Date().getFullYear();
      document.getElementById('budget2LineNote').value = line ? (line.note || '') : '';
      companySel.value = line && line.companyId ? line.companyId : '';
      onBudget2LineCompanyChange();
      if (line && line.orgUnitId) document.getElementById('budget2LineOrgUnit').value = line.orgUnitId;
      openLicenseModal('budget2LineModal');
    }
    // Chỉ Danh mục = Phần mềm (code 'SOFTWARE', đúng code mặc định đã seed ở
    // schema.sql — Admin có thể đổi TÊN nhưng không đổi được code) mới hiện ô
    // "Phần mềm liên kết". preselectId truyền vào khi mở modal Sửa (giữ đúng
    // lựa chọn cũ của dòng); gọi không tham số khi người dùng tự đổi Danh mục
    // giữa chừng (luôn reset về "Không liên kết" vì đổi danh mục nghĩa là
    // không còn chắc phần mềm cũ còn hợp lệ nữa).
    function onBudget2LineCategoryChange(preselectId) {
      const isSoftware = document.getElementById('budget2LineCategory').value === 'SOFTWARE';
      const wrap = document.getElementById('budget2LineSoftwareWrap');
      wrap.classList.toggle('hidden', !isSoftware);
      const sel = document.getElementById('budget2LineSoftware');
      sel.innerHTML = '<option value="">-- Không liên kết --</option>' + budget2DB.software.map(s => `<option value="${s.id}">${escapeHtml(s.name)} (${s.licenseType === 'PERPETUAL' ? 'Vĩnh viễn' : 'Theo năm'})</option>`).join('');
      sel.value = preselectId || '';
    }
    // "Loại công ty" là thuộc tính của CÔNG TY (bảng lic_companies), không
    // phải của dòng ngân sách — chọn ở đây chỉ để tiện sửa ngay tại chỗ thay
    // vì phải qua màn "Tổ chức công ty" riêng, lưu xong sẽ áp dụng cho MỌI
    // dòng ngân sách khác của cùng công ty đó (xem saveBudget2Line). Chỉ hiện
    // khi có chọn Công ty, và chỉ cho sửa khi user có quyền License/Admin
    // (đúng quyền hạn của API PUT /api/license/companies/:id) — người không
    // đủ quyền vẫn thấy Loại công ty hiện tại nhưng ô bị khóa.
    function onBudget2LineCompanyChange() {
      const companyId = Number(document.getElementById('budget2LineCompany').value) || null;
      const sel = document.getElementById('budget2LineOrgUnit');
      const units = companyId ? budget2DB.orgUnits.filter(u => u.companyId === companyId) : budget2DB.orgUnits;
      sel.innerHTML = '<option value="">-- Không chọn --</option>' + units.map(u => `<option value="${u.id}">${escapeHtml(u.name)}</option>`).join('');

      const wrap = document.getElementById('budget2LineCompanyTypeWrap');
      const typeSel = document.getElementById('budget2LineCompanyType');
      const company = companyId ? budget2DB.companies.find(c => c.id === companyId) : null;
      wrap.classList.toggle('hidden', !company);
      if (company) {
        typeSel.value = company.companyType || 'KHAC';
        const canEdit = !!(currentUser && currentUser.perms && (currentUser.perms.admin || currentUser.perms.licenseManager));
        typeSel.disabled = !canEdit;
        document.getElementById('budget2LineCompanyTypeHint').classList.toggle('hidden', canEdit);
      }
    }
    async function saveBudget2Line() {
      const stage = document.getElementById('budget2LineModalStage').value;
      const editId = document.getElementById('budget2LineEditId').value;
      const content = document.getElementById('budget2LineContent').value.trim();
      if (!content) return showToast('Vui lòng nhập Nội dung.', 'warning');
      const body = {
        content,
        description: document.getElementById('budget2LineDescription').value.trim(),
        quantity: Number(document.getElementById('budget2LineQuantity').value),
        unitPrice: parseThousandsInput(document.getElementById('budget2LineUnitPrice').value),
        vatPercent: Number(document.getElementById('budget2LineVat').value),
        budgetType: document.getElementById('budget2LineType').value,
        itemCategory: document.getElementById('budget2LineCategory').value,
        softwareId: document.getElementById('budget2LineSoftware').value || null,
        budgetMonth: Number(document.getElementById('budget2LineMonth').value),
        budgetYear: Number(document.getElementById('budget2LineYear').value),
        companyId: document.getElementById('budget2LineCompany').value || null,
        orgUnitId: document.getElementById('budget2LineOrgUnit').value || null,
        note: document.getElementById('budget2LineNote').value.trim()
      };
      const companyTypeWrap = document.getElementById('budget2LineCompanyTypeWrap');
      const companyTypeChange = (!companyTypeWrap.classList.contains('hidden') && !document.getElementById('budget2LineCompanyType').disabled && body.companyId)
        ? { companyId: Number(body.companyId), newType: document.getElementById('budget2LineCompanyType').value }
        : null;
      try {
        if (editId) {
          await apiFetch(`/api/budget2/lines/${editId}`, { method: 'PUT', body: JSON.stringify(body) });
        } else if (stage === 'APPROVED') {
          await apiFetch('/api/budget2/lines/approved-direct', { method: 'POST', body: JSON.stringify(body) });
        } else {
          await apiFetch('/api/budget2/lines', { method: 'POST', body: JSON.stringify(body) });
        }
        // Loại công ty là thuộc tính của Công ty, không của dòng ngân sách —
        // nếu người dùng đổi giá trị này ngay tại modal, ghi thẳng vào công
        // ty qua API sẵn có (PUT /api/license/companies/:id), chỉ gọi khi
        // thực sự đổi để tránh ghi audit log thừa mỗi lần lưu dòng.
        if (companyTypeChange) {
          const company = budget2DB.companies.find(c => c.id === companyTypeChange.companyId);
          if (company && company.companyType !== companyTypeChange.newType) {
            await apiFetch(`/api/license/companies/${company.id}`, {
              method: 'PUT',
              body: JSON.stringify({ name: company.name, code: company.code, companyType: companyTypeChange.newType })
            });
          }
        }
        budget2DB.loaded = false;
        await loadBudget2BootstrapData();
        closeLicenseModal('budget2LineModal');
        renderBudget2ProposedTable();
        renderBudget2ApprovedTable();
        renderBudget2UsedTable();
        showToast(editId ? 'Đã lưu.' : 'Đã lưu nháp — bấm "Gửi phê duyệt" khi sẵn sàng gửi đi.', 'success');
      } catch (err) { showToast(err.message, 'danger'); }
    }

    // --- Sub-tab: Ngân sách phê duyệt (liệt kê theo OPEX/CAPEX) — CHỈ giai
    // đoạn này mới có bước duyệt/từ chối thật sự trong cả module. Dòng ở đây
    // có thể tới từ 1 đề xuất được gửi sang, hoặc nhập trực tiếp — cả 2 đều
    // bắt đầu ở trạng thái Chờ duyệt và phải qua Duyệt/Từ chối như nhau. ---
    function renderBudget2ApprovedTable() {
      const container = document.getElementById('budget2ApprovedContainer');
      if (!container) return;
      const isAdmin = !!(currentUser && currentUser.perms && currentUser.perms.admin);
      const allRows = budget2DB.lines.filter(l => l.stage === 'APPROVED').sort((a, b) => b.id - a.id);
      const filtered = budget2ApplyFilters(allRows, 'approved');
      const grouped = budget2GroupByYear(filtered);
      const thead = `<thead><tr class="bg-gray-100 text-left">
        <th class="border p-2 w-8"><input type="checkbox" ${dchg('onBudget2SelectAllToggle', 'approved', LIVE_CHECKED, LIVE_EL)}></th>
        <th class="border p-2 w-10">#</th><th class="border p-2">Nội dung</th><th class="border p-2">Mô tả</th>
        <th class="border p-2 text-right">SL</th><th class="border p-2 text-right">Đơn giá</th><th class="border p-2 text-right">VAT</th>
        <th class="border p-2 text-right">Thành tiền</th><th class="border p-2 text-center">Loại</th><th class="border p-2 text-center">Danh mục</th><th class="border p-2 text-center">Liên kết</th><th class="border p-2 text-center">Tháng</th><th class="border p-2 text-center">Năm</th>
        <th class="border p-2">Công ty</th><th class="border p-2 text-center">Loại công ty</th><th class="border p-2">Khối/Ban/Phòng</th><th class="border p-2">Ghi chú</th>
        <th class="border p-2 text-center">Trạng thái</th><th class="border p-2 text-center w-24">Thao tác</th>
      </tr></thead>`;
      const rowsHtmlFn = (pageRows, startIdx) => pageRows.map((l, i) => {
        // (Khóa sửa khi đang chờ duyệt) Xem chú thích tương ứng ở
        // renderBudget2ProposedTable() — logic giống hệt.
        const canEditNow = isAdmin || l.status === 'DRAFT' || (l.status === 'SUBMITTED' && l.editRequested);
        // (Quyền Người duyệt — tách riêng khỏi Quản lý) Xem chú thích tương
        // ứng ở renderBudget2ProposedTable() — logic giống hệt.
        const canDecideNow = isAdmin || !!(currentUser && currentUser.perms && currentUser.perms.budgetApprover);
        // (Quyền "Tự phê duyệt ngân sách") Xem chú thích đầy đủ ở
        // renderBudget2ProposedTable() — logic giống hệt.
        const canSelfApprove = !!(currentUser && currentUser.perms && currentUser.perms.budgetSelfApprove) && l.createdBy === (currentUser && currentUser.username);
        // Gọn lại: chỉ giữ Duyệt/Từ chối hiện thẳng trên dòng; Sửa/Bổ sung/
        // Xóa gộp vào menu "⋮" (renderRowActionsMenu, dùng chung cơ chế đã
        // có sẵn cho bảng Tài liệu).
        const menuItems = [
          canEditNow ? `<button ${dc('editBudget2LineFromMenu', 'APPROVED', l.id)} class="block w-full text-left px-3 py-2 text-xs hover:bg-gray-100">✏️ Sửa</button>` : '',
          (canEditNow && l.status !== 'DRAFT') ? `<button ${dc('supplementBudget2LineFromMenu', 'APPROVED', l.id)} class="block w-full text-left px-3 py-2 text-xs hover:bg-gray-100">📝 Bổ sung</button>` : '',
          isAdmin ? `<button ${dc('deleteBudget2LineFromMenu', l.id)} class="block w-full text-left px-3 py-2 text-xs text-danger-700 hover:bg-danger-50">🗑️ Xóa</button>` : '',
          isAdmin ? `<button ${dc('openBudget2OwnerModal', 'APPROVED', l.id)} class="block w-full text-left px-3 py-2 text-xs hover:bg-gray-100">👤 Đổi người phụ trách</button>` : ''
        ];
        const decidedNote = `<span class="text-gray-400 italic text-[11px] block">${escapeHtml(l.decidedBy || '')}</span>`;
        const menuId = `rowMenu_approved_${l.id}`;
        let actions;
        if (l.status === 'DRAFT') {
          actions = `<div class="inline-flex items-center gap-1">
            <button ${dc('submitBudget2Line', l.id)} class="text-xs bg-blue-600 text-white px-2 h-7 rounded font-semibold shadow-sm hover:bg-blue-700 whitespace-nowrap" title="Gửi phê duyệt">🚀 Gửi</button>
            ${renderRowActionsMenu(menuId, menuItems)}
          </div>`;
        } else if (l.status === 'SUBMITTED' && (canDecideNow || canSelfApprove)) {
          // Chờ duyệt: chỉ Admin mới thấy nút Xóa (server cũng chặn xóa với
          // người không phải Admin).
          actions = `<div class="inline-flex items-center gap-1">
            <button ${dc('approveBudget2Line', l.id)} class="text-xs bg-success-600 text-white w-7 h-7 rounded font-semibold shadow-sm hover:bg-success-700" title="Duyệt">✔️</button>
            ${canDecideNow ? `
            <button ${dc('rejectBudget2Line', l.id)} class="text-xs bg-danger-600 text-white w-7 h-7 rounded font-semibold shadow-sm hover:bg-danger-700" title="Từ chối">✖️</button>
            <button ${dc('requestBudget2LineSupplement', l.id)} class="text-xs bg-amber-500 text-white w-7 h-7 rounded font-semibold shadow-sm hover:bg-amber-600" title="Yêu cầu người tạo bổ sung/sửa lại">📋</button>` : ''}
            ${renderRowActionsMenu(menuId, menuItems)}
          </div>`;
        } else if (l.status === 'SUBMITTED') {
          actions = `<span class="text-gray-400 italic text-[11px] block">Chờ người duyệt xử lý</span>`;
        } else if (isAdmin) {
          // Đã duyệt/từ chối: chỉ Admin được sửa/bổ sung/xóa lại. Sửa dòng đã
          // DUYỆT sẽ tự đồng bộ luôn dòng Sử dụng tương ứng (server lo);
          // xóa dòng đã DUYỆT chỉ được nếu dòng Sử dụng đó chưa có mục
          // con (server tự kiểm tra, báo lỗi rõ nếu không được).
          actions = `<div class="inline-flex items-center gap-1">${decidedNote}${renderRowActionsMenu(menuId, menuItems)}</div>`;
        } else {
          actions = decidedNote;
        }
        return `<tr>
          <td class="border p-2 text-center"><input type="checkbox" data-budget2-row-check="approved" data-id="${l.id}" ${budget2SelectedIds.approved.has(l.id) ? 'checked' : ''} ${dchg('onBudget2RowCheckToggle', 'approved', l.id, LIVE_CHECKED)}></td>
          <td class="border p-2 text-center">${startIdx + i + 1}</td>
          <td class="border p-2">${escapeHtml(l.content)}</td>
          <td class="border p-2">${escapeHtml(l.description || '')}</td>
          <td class="border p-2 text-right">${l.quantity}</td>
          <td class="border p-2 text-right">${formatMoney(l.unitPrice)}</td>
          <td class="border p-2 text-right">${l.vatPercent}%</td>
          <td class="border p-2 text-right font-bold">${formatMoney(l.totalAmount)}</td>
          <td class="border p-2 text-center">${budget2TypeBadge(l.budgetType)}</td>
          <td class="border p-2 text-center">${budget2CategoryBadge(l.itemCategory)}</td>
          <td class="border p-2 text-center">${budget2LinkStatusBadge(l)}</td>
          <td class="border p-2 text-center">${l.budgetMonth || '—'}</td>
          <td class="border p-2 text-center">${l.budgetYear || '—'}</td>
          <td class="border p-2">${budget2CompanyCell(l)}</td>
          <td class="border p-2 text-center">${budget2CompanyTypeBadge(budget2CompanyType(l.companyId))}</td>
          <td class="border p-2">${budget2OrgUnitCell(l)}</td>
          <td class="border p-2">${escapeHtml(l.note || '')}</td>
          <td class="border p-2 text-center">${budget2StatusBadge(l.status)}${budget2PeopleInfoHtml(l)}</td>
          <td class="border p-2 text-center whitespace-nowrap">${actions}</td>
        </tr>`;
      }).join('');
      const footerHtmlFn = (rows) => {
        const subtotal = rows.filter(l => l.status === 'APPROVED').reduce((s, l) => s + l.totalAmount, 0);
        return `<tr class="bg-gray-50 font-bold"><td colspan="8" class="border p-2 text-right">Tổng đã duyệt (năm này)</td><td class="border p-2 text-right">${formatMoney(subtotal)}</td><td class="border p-2" colspan="10"></td></tr>`;
      };
      container.innerHTML = `<div class="flex justify-end mb-2">
          <button ${dc('openBudget2LineModal', 'APPROVED', null)} class="btn-primary px-3 py-1.5 rounded text-xs font-bold">+ Thêm dòng phê duyệt (lưu nháp)</button>
        </div>`
        + budget2RenderFilterBar('approved')
        + (allRows.length ? budget2RenderYearGroups('approved', grouped, 19, rowsHtmlFn, thead, footerHtmlFn) : '<div class="text-xs text-gray-400 italic p-4 border rounded">Chưa có dòng ngân sách phê duyệt nào.</div>');
      budget2RenderBulkBar('approved');
    }

    // --- Sub-tab: Ngân sách sử dụng (phân cấp mục cha/con) ---
    function renderBudget2UsedTable() {
      const container = document.getElementById('budget2UsedContainer');
      if (!container) return;
      const allParents = budget2DB.lines.filter(l => l.stage === 'USED' && !l.parentId).sort((a, b) => b.id - a.id);
      // Lọc ở CẤP MỤC CHA (giống Đề xuất/Phê duyệt) — mục con luôn đi kèm
      // theo mục cha của nó, không lọc/phân trang riêng (thường không nhiều).
      const filtered = budget2ApplyFilters(allParents, 'used');
      const grouped = budget2GroupByYear(filtered);
      const parentCardHtml = (p) => {
        const children = budget2DB.lines.filter(l => l.parentId === p.id).sort((a, b) => a.id - b.id);
        const usedSum = children.reduce((s, c) => s + c.totalAmount, 0);
        const remaining = p.totalAmount - usedSum;
        return `<div class="border rounded mb-3">
          <div class="flex flex-wrap justify-between items-center gap-2 bg-gray-50 p-2 border-b">
            <div class="flex items-start gap-2">
              <input type="checkbox" class="mt-1" data-budget2-row-check="used" data-id="${p.id}" ${budget2SelectedIds.used.has(p.id) ? 'checked' : ''} ${dchg('onBudget2RowCheckToggle', 'used', p.id, LIVE_CHECKED)}>
              <div>
                <span class="font-bold text-gray-800 text-sm">${escapeHtml(p.content)}</span>
                ${budget2TypeBadge(p.budgetType)} ${budget2CategoryBadge(p.itemCategory)} ${budget2UsageStatusBadge(p.usageStatus)}
                <span class="text-[10px] font-bold text-gray-600 bg-gray-100 px-2 py-0.5 rounded-full ml-1">Tháng ${p.budgetMonth || '—'}/${p.budgetYear || '—'}</span>
                <span class="text-[11px] text-gray-500 ml-2">${budget2CompanyOrgLabel(p)}</span>
                ${budget2CompanyTypeBadge(budget2CompanyType(p.companyId))}
                ${budget2PeopleInfoHtml(p)}
              </div>
            </div>
            <div class="flex items-center gap-2">
              <span class="text-xs font-semibold text-gray-600">Ngân sách được duyệt: ${formatMoney(p.totalAmount)}</span>
              <button ${dc('openBudget2UsedParentModal', p.id)} class="text-blue-600 hover:underline text-xs font-bold" title="Sửa Công ty/Đơn vị/Ghi chú">✏️ Sửa</button>
              <button ${dc('deleteBudget2Line', p.id)} class="text-red-600 hover:underline text-xs font-bold" title="Chỉ xóa được khi chưa có mục con">🗑️ Xóa</button>
              <button ${dc('openBudget2ChildModal', p.id, null)} class="btn-primary px-2 py-1 rounded text-[11px] font-bold">+ Mục con</button>
            </div>
          </div>
          <div class="overflow-x-auto">
            <table class="w-full text-xs border-collapse">
              <thead><tr class="bg-gray-100 text-left">
                <th class="border p-2 w-8"></th><th class="border p-2 w-10">#</th><th class="border p-2">Nội dung</th><th class="border p-2">Mô tả</th>
                <th class="border p-2 text-right">SL</th><th class="border p-2 text-right">Đơn giá</th><th class="border p-2 text-right">VAT</th>
                <th class="border p-2 text-right">Thành tiền</th><th class="border p-2 text-center">Loại</th><th class="border p-2 text-center">Tháng mua</th><th class="border p-2">Lý do tái phân bổ</th><th class="border p-2">Ghi chú</th><th class="border p-2">Người tạo/sửa</th><th class="border p-2 text-center w-16">Thao tác</th>
              </tr></thead>
              <tbody>
                ${children.length ? children.map((c, i) => `<tr>
                  <td class="border p-2 text-center"><input type="checkbox" data-budget2-row-check="used" data-id="${c.id}" ${budget2SelectedIds.used.has(c.id) ? 'checked' : ''} ${dchg('onBudget2RowCheckToggle', 'used', c.id, LIVE_CHECKED)}></td>
                  <td class="border p-2 text-center">${i + 1}</td>
                  <td class="border p-2">${escapeHtml(c.content)}</td>
                  <td class="border p-2">${escapeHtml(c.description || '')}</td>
                  <td class="border p-2 text-right">${c.quantity}</td>
                  <td class="border p-2 text-right">${formatMoney(c.unitPrice)}</td>
                  <td class="border p-2 text-right">${c.vatPercent}%</td>
                  <td class="border p-2 text-right font-bold">${formatMoney(c.totalAmount)}</td>
                  <td class="border p-2 text-center">${budget2TypeBadge(c.budgetType)}</td>
                  <td class="border p-2 text-center">${c.purchaseMonth || '—'}</td>
                  <td class="border p-2">${escapeHtml(c.reallocationReason || '')}</td>
                  <td class="border p-2">${escapeHtml(c.note || '')}</td>
                  <td class="border p-2">${budget2PeopleInfoHtml(c)}</td>
                  <td class="border p-2 text-center whitespace-nowrap">
                    <button ${dc('openBudget2ChildModal', p.id, c.id)} class="text-blue-600 hover:underline mr-1" title="Sửa">✏️</button>
                    <button ${dc('deleteBudget2Line', c.id)} class="text-red-600 hover:underline" title="Xóa">🗑️</button>
                  </td>
                </tr>`).join('') : '<tr><td colspan="14" class="text-center p-3 text-gray-400 italic">Chưa có mục sử dụng con nào.</td></tr>'}
                <tr class="bg-emerald-50 font-bold"><td colspan="7" class="border p-2 text-right">Ngân sách còn lại</td><td class="border p-2 text-right ${remaining < 0 ? 'text-red-600' : 'text-emerald-700'}">${formatMoney(remaining)}</td><td colspan="6" class="border p-2"></td></tr>
              </tbody>
            </table>
          </div>
        </div>`;
      };
      const rowsHtmlFn = (pageRows) => pageRows.map(parentCardHtml).join('');
      // Khối "Năm" ở đây bọc các thẻ mục cha (mỗi thẻ tự có bảng con riêng)
      // thay vì 1 bảng phẳng — dùng colCount=1 vì rowsHtmlFn không sinh <tr>.
      container.innerHTML = budget2RenderFilterBar('used')
        + (allParents.length
            ? budget2RenderYearGroupsFreeform('used', grouped, rowsHtmlFn)
            : '<div class="text-xs text-gray-400 italic p-4 border rounded">Chưa có mục ngân sách sử dụng nào — mục sẽ tự sinh khi duyệt đề xuất hoặc thêm dòng phê duyệt trực tiếp.</div>');
      budget2RenderBulkBar('used');
    }
    // Biến thể của budget2RenderYearGroups cho nội dung KHÔNG phải bảng phẳng
    // (Sử dụng: mỗi mục cha là 1 thẻ card có bảng con riêng bên trong) — vẫn
    // chia tab + phân trang theo năm y hệt, chỉ khác phần thân là contentHtmlFn
    // trả thẳng HTML card thay vì <tr>.
    function budget2RenderYearGroupsFreeform(key, allYearRows, contentHtmlFn) {
      if (!allYearRows.length) return `<div class="text-xs text-gray-400 italic p-4 border rounded">Không có mục nào khớp bộ lọc.</div>`;
      const pageSize = budget2PageSizeState[key] || 10;
      return [budget2PickActiveYear(key, allYearRows)].map(([year, rows]) => {
        const pageState = budget2PageState[key];
        const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
        if (!pageState[year] || pageState[year] > totalPages) pageState[year] = 1;
        const page = pageState[year];
        const start = (page - 1) * pageSize;
        const pageRows = rows.slice(start, start + pageSize);
        let pagBtns = '';
        for (let p = 1; p <= totalPages; p++) {
          pagBtns += `<button ${dc('onBudget2PageChange', key, year, p)} class="text-[11px] font-bold px-2.5 py-1 rounded border ${p === page ? 'bg-blue-600 border-blue-600 text-white' : 'bg-white text-gray-700'}">${p}</button>`;
        }
        return `${budget2YearTabsHtml(key, allYearRows, 'mục')}<div class="mb-3">
          <div class="border rounded p-2">
            ${contentHtmlFn(pageRows)}
            ${totalPages > 1 ? `<div class="flex justify-center gap-1 py-2">${pagBtns}</div>` : ''}
          </div>
        </div>`;
      }).join('');
    }

    // --- Sửa dòng cha Ngân sách sử dụng — CHỈ Công ty/Đơn vị/Ghi chú (xem
    // ghi chú khóa cứng ở server.js, PUT .../lines/:id nhánh USED && !parent_id) ---
    function openBudget2UsedParentModal(id) {
      const p = budget2DB.lines.find(l => l.id === id);
      if (!p) return;
      document.getElementById('budget2UsedParentEditId').value = id;
      document.getElementById('budget2UsedParentContent').value = p.content;
      const companySel = document.getElementById('budget2UsedParentCompany');
      companySel.innerHTML = '<option value="">-- Không chọn --</option>' + budget2DB.companies.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
      companySel.value = p.companyId || '';
      onBudget2UsedParentCompanyChange();
      if (p.orgUnitId) document.getElementById('budget2UsedParentOrgUnit').value = p.orgUnitId;
      document.getElementById('budget2UsedParentNote').value = p.note || '';
      openLicenseModal('budget2UsedParentModal');
    }
    function onBudget2UsedParentCompanyChange() {
      const companyId = Number(document.getElementById('budget2UsedParentCompany').value) || null;
      const sel = document.getElementById('budget2UsedParentOrgUnit');
      const units = companyId ? budget2DB.orgUnits.filter(u => u.companyId === companyId) : budget2DB.orgUnits;
      sel.innerHTML = '<option value="">-- Không chọn --</option>' + units.map(u => `<option value="${u.id}">${escapeHtml(u.name)}</option>`).join('');
    }
    async function saveBudget2UsedParent() {
      const id = document.getElementById('budget2UsedParentEditId').value;
      const body = {
        companyId: document.getElementById('budget2UsedParentCompany').value || null,
        orgUnitId: document.getElementById('budget2UsedParentOrgUnit').value || null,
        note: document.getElementById('budget2UsedParentNote').value.trim()
      };
      try {
        await apiFetch(`/api/budget2/lines/${id}`, { method: 'PUT', body: JSON.stringify(body) });
        closeLicenseModal('budget2UsedParentModal');
        budget2DB.loaded = false;
        await loadBudget2BootstrapData();
        renderBudget2UsedTable();
        showToast('Đã lưu.', 'success');
      } catch (err) { showToast(err.message, 'danger'); }
    }

    function openBudget2ChildModal(parentId, editId) {
      const parent = budget2DB.lines.find(l => l.id === parentId);
      if (!parent) return;
      document.getElementById('budget2ChildParentId').value = parentId;
      document.getElementById('budget2ChildEditId').value = editId || '';
      document.getElementById('budget2ChildModalTitle').textContent = (editId ? 'Sửa mục sử dụng con — ' : 'Thêm mục sử dụng con — ') + parent.content;
      const child = editId ? budget2DB.lines.find(l => l.id === editId) : null;
      document.getElementById('budget2ChildContent').value = parent.content;
      document.getElementById('budget2ChildDescription').value = parent.description || '';
      document.getElementById('budget2ChildQuantity').value = child ? child.quantity : 1;
      document.getElementById('budget2ChildUnitPrice').value = digitsToThousands(String(child ? child.unitPrice : 0));
      document.getElementById('budget2ChildVat').value = child ? child.vatPercent : 0;
      document.getElementById('budget2ChildType').value = child ? child.budgetType : parent.budgetType;
      document.getElementById('budget2ChildPurchaseMonth').value = child ? (child.purchaseMonth || new Date().getMonth() + 1) : (new Date().getMonth() + 1);
      document.getElementById('budget2ChildNote').value = child ? (child.note || '') : '';
      document.getElementById('budget2ChildReason').value = child ? (child.reallocationReason || '') : '';
      toggleBudget2ChildReasonField();
      openLicenseModal('budget2ChildModal');
    }
    // Mục con chỉ cần nhập Lý do tái phân bổ khi Loại ngân sách của nó khác
    // với Loại của mục cha (đúng yêu cầu "nếu ngân sách khác với lý do ban
    // đầu phải nhập lý do không dùng đúng ngân sách mà dùng sang hệ thống khác").
    function toggleBudget2ChildReasonField() {
      const parentId = Number(document.getElementById('budget2ChildParentId').value);
      const parent = budget2DB.lines.find(l => l.id === parentId);
      const type = document.getElementById('budget2ChildType').value;
      document.getElementById('budget2ChildReasonWrap').classList.toggle('hidden', !parent || type === parent.budgetType);
    }
    async function saveBudget2Child() {
      const parentId = document.getElementById('budget2ChildParentId').value;
      const editId = document.getElementById('budget2ChildEditId').value;
      const content = document.getElementById('budget2ChildContent').value.trim();
      if (!content) return showToast('Vui lòng nhập Nội dung.', 'warning');
      const body = {
        content,
        description: document.getElementById('budget2ChildDescription').value.trim(),
        quantity: Number(document.getElementById('budget2ChildQuantity').value),
        unitPrice: parseThousandsInput(document.getElementById('budget2ChildUnitPrice').value),
        vatPercent: Number(document.getElementById('budget2ChildVat').value),
        budgetType: document.getElementById('budget2ChildType').value,
        purchaseMonth: Number(document.getElementById('budget2ChildPurchaseMonth').value),
        note: document.getElementById('budget2ChildNote').value.trim(),
        reallocationReason: document.getElementById('budget2ChildReason').value.trim()
      };
      try {
        if (editId) {
          await apiFetch(`/api/budget2/lines/${editId}`, { method: 'PUT', body: JSON.stringify(body) });
        } else {
          await apiFetch(`/api/budget2/lines/${parentId}/children`, { method: 'POST', body: JSON.stringify(body) });
        }
        budget2DB.loaded = false;
        await loadBudget2BootstrapData();
        closeLicenseModal('budget2ChildModal');
        renderBudget2UsedTable();
        showToast('Đã lưu.', 'success');
      } catch (err) { showToast(err.message, 'danger'); }
    }

    // --- Sub-tab: Báo cáo — gộp cả 7 loại báo cáo yêu cầu vào 1 bộ lọc
    // (Nhóm theo x Loại ngân sách x Giai đoạn/So sánh) ---
    function renderBudget2Reports() {
      apiFetch('/api/budget2/reports').then(data => {
        budget2ReportsData = data;
        const scopeBanner = document.getElementById('budget2ReportScopeBanner');
        if (scopeBanner) scopeBanner.innerHTML = budget2ReportScopeBannerHtml();
        populateBudget2ReportYearSelect();
        renderBudget2ReportTable();
        renderBudget2OverviewYearChips();
        budget2SyncStageSelects();
        renderBudget2QuickReports();
        renderBudget2CompanyTypeAndMonthReports();
        renderBudget2FlexStageReport();
      }).catch(err => showToast(err.message || 'Không thể tải báo cáo ngân sách.', 'danger'));
    }
    // Đồng bộ 2 ô "Loại báo cáo" (Năm chính/Năm so sánh) với đúng state đang
    // giữ — chỉ set .value (option cố định, không cần dựng lại <option> như
    // ô Năm vốn phụ thuộc dữ liệu thật đang có).
    function budget2SyncStageSelects() {
      const p = document.getElementById('budget2PrimaryStageSelect');
      const c = document.getElementById('budget2CompareStageSelect');
      if (p) p.value = budget2PrimaryStage;
      if (c) c.value = budget2CompareStage;
    }
    function onBudget2StageSelectChange() {
      const p = document.getElementById('budget2PrimaryStageSelect');
      const c = document.getElementById('budget2CompareStageSelect');
      if (p) budget2PrimaryStage = p.value;
      if (c) budget2CompareStage = c.value;
      renderBudget2FlexStageReport();
    }

    // Năm báo cáo áp dụng cho "Bốn lát cắt nhanh" + "Báo cáo đa chiều" (KHÔNG
    // áp dụng cho "Tra cứu chi tiết" — mục đó có bộ lọc Tháng/Năm riêng).
    // Tách thành 2 ô riêng: "Năm ngân sách" (budget2PrimaryYear) chọn ĐÚNG 1
    // năm chính — luôn tô màu đậm (màu gốc của từng biểu đồ) trong mọi
    // card/biểu đồ; "Năm so sánh" (budget2CompareYears) chọn THÊM được nhiều
    // năm khác để đối chiếu — tô màu nhạt hơn, phân biệt với năm chính lẫn
    // các năm lịch sử còn lại (xám). Mỗi năm trong budget2SelectedYears()
    // (năm chính + các năm so sánh) lặp lại đúng 1 bộ card/biểu đồ gắn nhãn
    // năm đó cho (a)/(e), giống kỹ thuật small-multiples đã dùng cho "Theo
    // Tháng x Loại công ty".
    // null = chưa từng chọn — renderBudget2OverviewYearChips() tự chọn năm
    // mặc định hợp lý ở lần render đầu tiên (xem bên dưới), thay vì cứng
    // theo năm dương lịch hiện tại như trước (BUG: nếu ngân sách được lập
    // sẵn cho năm SAU — VD lập kế hoạch 2027 từ giữa năm 2026 — mặc định
    // "năm hiện tại" không hề có dữ liệu, báo cáo trống trơn ngay từ đầu
    // khiến người dùng tưởng nhầm là lỗi/chưa duyệt).
    let budget2PrimaryYear = null;
    let budget2CompareYears = [];
    // (Bộ lọc Loại báo cáo theo từng Năm) Mỗi cặp Năm (chính/so sánh) nay đi
    // kèm 1 "Loại báo cáo" riêng (Đề xuất/Phê duyệt/Sử dụng) — thay thế hẳn 4
    // tab cũ (Tổng hợp/Đề xuất/Phê duyệt/Sử dụng). Dùng chung domain chữ
    // thường 'propose'/'approved'/'used' xuyên suốt (khớp BUDGET2_STAGE_METRIC
    // bên dưới) cho cả phần biểu đồ (renderBudget2FlexStageReport, dựa trên
    // budget2ReportsData) lẫn báo cáo xuất "kiểu mẫu CNTT" (BUDGET2_STAGE_DB
    // suy ra đúng giá trị stage viết hoa của budget2_lines).
    let budget2PrimaryStage = 'approved';
    let budget2CompareStage = 'used';
    // Khử trùng lặp vì năm so sánh nay có thể TRÙNG năm chính (xem
    // renderBudget2OverviewYearChips()) — nếu không khử, "Bốn lát cắt nhanh"/
    // "Báo cáo đa chiều" (dùng hàm này để lặp 1 khối/năm) sẽ vẽ 2 khối giống
    // hệt nhau cho cùng 1 năm.
    function budget2SelectedYears() { return [...new Set([budget2PrimaryYear, ...budget2CompareYears])]; }
    function renderBudget2OverviewYearChips() {
      const yearSelect = document.getElementById('budget2PrimaryYearSelect');
      const chipsBox = document.getElementById('budget2CompareYearChips');
      if (!yearSelect || !chipsBox || !budget2ReportsData) return;
      const dataYears = budget2AllYearsPresent() || [];
      // Lần đầu (budget2PrimaryYear vẫn null): chọn năm MỚI NHẤT có dữ liệu
      // thật, không phải năm dương lịch hiện tại — xem chú thích ở khai báo
      // biến. Chỉ áp dụng đúng 1 lần lúc mới vào Báo cáo — sau đó luôn tôn
      // trọng lựa chọn của người dùng dù năm đó có dữ liệu hay không (VD họ
      // cố tình xem 1 năm trống để xác nhận).
      if (budget2PrimaryYear === null) budget2PrimaryYear = dataYears.length ? dataYears[dataYears.length - 1] : new Date().getFullYear();
      const years = new Set([...dataYears, budget2PrimaryYear, ...budget2CompareYears]);
      const sorted = [...years].sort((a, b) => a - b);
      yearSelect.innerHTML = sorted.map(y => `<option value="${y}" ${y === budget2PrimaryYear ? 'selected' : ''}>${y}</option>`).join('');
      // (Cho phép so sánh CÙNG 1 năm) KHÔNG loại bỏ budget2PrimaryYear khỏi
      // danh sách chip nữa — người dùng cần so sánh CHÍNH năm đó giữa 2 Loại
      // báo cáo khác nhau (VD Phê duyệt 2027 vs Sử dụng 2027), không chỉ so
      // sánh giữa 2 năm khác nhau. Xem budget2FlexSide()/
      // budget2TemplateYearStagePairs() — cả 2 đều xử lý đúng khi năm chính
      // và năm so sánh trùng nhau (mỗi vế vẫn mang đúng Loại báo cáo riêng).
      const compareOptions = sorted;
      chipsBox.innerHTML = compareOptions.length
        ? compareOptions.map(y => {
            const active = budget2CompareYears.includes(y);
            return `<button type="button" ${dc('toggleBudget2OverviewYear', y)} class="px-2.5 py-1 rounded-full border text-xs font-semibold transition ${active ? 'bg-teal-100 text-teal-700 border-teal-400' : 'bg-white text-gray-600 border-gray-300 hover:border-teal-400'}">${y}</button>`;
          }).join('')
        : '<span class="text-[11px] text-gray-400 italic">Chưa có năm khác để so sánh.</span>';
    }
    function onBudget2PrimaryYearChange() {
      budget2PrimaryYear = Number(document.getElementById('budget2PrimaryYearSelect').value);
      // (Cho phép so sánh CÙNG 1 năm) Không còn tự động bỏ năm chính khỏi
      // danh sách so sánh nữa — xem chú thích ở renderBudget2OverviewYearChips().
      renderBudget2OverviewYearChips();
      renderBudget2QuickReports();
      renderBudget2CompanyTypeAndMonthReports();
      renderBudget2FlexStageReport();
    }
    function toggleBudget2OverviewYear(year) {
      year = Number(year);
      const idx = budget2CompareYears.indexOf(year);
      if (idx !== -1) budget2CompareYears.splice(idx, 1);
      else budget2CompareYears.push(year);
      budget2CompareYears.sort((a, b) => a - b);
      renderBudget2OverviewYearChips();
      renderBudget2QuickReports();
      renderBudget2CompanyTypeAndMonthReports();
      renderBudget2FlexStageReport();
    }

    // (Đợt Ngân sách 2.0 — mục 4) 4 lát cắt nhanh dựng trực tiếp từ dữ liệu
    // /api/budget2/reports đã tải (total theo năm cho b/c/d, byCompany lọc
    // đúng năm hiện tại cho a) — không cần gọi thêm API, không cần chỉnh bộ
    // lọc "Theo kỳ"/"So sánh nhiều kỳ" bên dưới.
    // color = màu năm chính (đậm); compareColor = màu năm so sánh (nhạt hơn,
    // phân biệt với năm chính); mọi năm còn lại trong lịch sử luôn tô xám.
    function budget2QuickBarChart(series, color, compareColor, primaryYear, compareYears) {
      const w = 460, h = 190, padL = 40, padR = 10, padT = 14, padB = 26;
      const innerW = w - padL - padR, innerH = h - padT - padB;
      const max = Math.max(1, Math.ceil(Math.max(...series.map(d => d.v), 1) / 100) * 100);
      const gridN = 4;
      let grid = '';
      for (let i = 0; i <= gridN; i++) {
        const gy = padT + innerH - (innerH * i / gridN);
        grid += `<line x1="${padL}" x2="${w - padR}" y1="${gy}" y2="${gy}" stroke="#e5e7eb" stroke-width="1"/>`;
        grid += `<text x="${padL - 6}" y="${gy + 3}" text-anchor="end" font-size="9" fill="#9ca3af">${Math.round(max * i / gridN)}</text>`;
      }
      const bw = innerW / series.length * 0.5;
      const bars = series.map((d, i) => {
        const slot = innerW / series.length;
        const x = padL + slot * i + (slot - bw) / 2;
        const bh = innerH * (d.v / max);
        const y = padT + innerH - bh;
        const fill = d.y === primaryYear ? color : (compareYears.includes(d.y) ? compareColor : '#c7ccd4');
        return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="3" fill="${fill}"/>`
          + `<text x="${(x + bw / 2).toFixed(1)}" y="${(y - 5).toFixed(1)}" text-anchor="middle" font-size="10" font-weight="700" fill="#1f2937">${Math.round(d.v).toLocaleString('vi-VN')}</text>`
          + `<text x="${(x + bw / 2).toFixed(1)}" y="${padT + innerH + 15}" text-anchor="middle" font-size="9" fill="#6b7280">${d.y}</text>`;
      }).join('');
      return `<svg viewBox="0 0 ${w} ${h}" width="100%" role="img">${grid}${bars}</svg>`;
    }
    function budget2QuickGroupedChart(data) {
      const w = 460, h = 200, padL = 44, padR = 10, padT = 14, padB = 40;
      const innerW = w - padL - padR, innerH = h - padT - padB;
      const max = Math.max(1, Math.ceil(Math.max(...data.map(d => Math.max(d.approved, d.used)), 1) / 100) * 100);
      const groupW = innerW / data.length;
      const barW = groupW * 0.28;
      const gridN = 4;
      let grid = '';
      for (let i = 0; i <= gridN; i++) {
        const gy = padT + innerH - (innerH * i / gridN);
        grid += `<line x1="${padL}" x2="${w - padR}" y1="${gy}" y2="${gy}" stroke="#e5e7eb" stroke-width="1"/>`;
        grid += `<text x="${padL - 6}" y="${gy + 3}" text-anchor="end" font-size="9" fill="#9ca3af">${Math.round(max * i / gridN)}</text>`;
      }
      const bars = data.map((d, i) => {
        const cx = padL + groupW * i + groupW / 2;
        const ah = innerH * (d.approved / max), uh = innerH * (d.used / max);
        const ax = cx - barW - 2, ux = cx + 2;
        const ay = padT + innerH - ah, uy = padT + innerH - uh;
        return `<rect x="${ax.toFixed(1)}" y="${ay.toFixed(1)}" width="${barW.toFixed(1)}" height="${ah.toFixed(1)}" rx="3" fill="#0284c7"/>`
          + `<text x="${(ax + barW / 2).toFixed(1)}" y="${(ay - 5).toFixed(1)}" text-anchor="middle" font-size="9.5" font-weight="700" fill="#1f2937">${Math.round(d.approved).toLocaleString('vi-VN')}</text>`
          + `<rect x="${ux.toFixed(1)}" y="${uy.toFixed(1)}" width="${barW.toFixed(1)}" height="${uh.toFixed(1)}" rx="3" fill="#0d9488"/>`
          + `<text x="${(ux + barW / 2).toFixed(1)}" y="${(uy - 5).toFixed(1)}" text-anchor="middle" font-size="9.5" font-weight="700" fill="#1f2937">${Math.round(d.used).toLocaleString('vi-VN')}</text>`
          + `<text x="${cx.toFixed(1)}" y="${padT + innerH + 15}" text-anchor="middle" font-size="9" fill="#6b7280">${escapeHtml(d.label)}</text>`;
      }).join('');
      return `<svg viewBox="0 0 ${w} ${h}" width="100%" role="img">${grid}${bars}</svg>`;
    }
    // Biểu đồ cột CHỒNG OPEX/CAPEX dùng chung cho mọi báo cáo "tách OPEX/CAPEX
    // + tổng" (theo Loại công ty, theo Tháng, theo Tháng x Loại công ty) — 1
    // cột/danh mục, chiều cao = Tổng (opex+capex), 2 đoạn màu OPEX (dưới)/
    // CAPEX (trên) — thể hiện ĐÚNG cả 3 số cùng lúc (opex, capex, tổng) trong
    // 1 cột duy nhất, không cần vẽ thêm 1 cột "Tổng" riêng thừa vì tổng chính
    // là chiều cao cả cột. Màu OPEX/CAPEX dùng đúng 2 màu đã có sẵn trong toàn
    // ứng dụng (budget2TypeBadge: OPEX=sky #0284c7, CAPEX=purple #7c3aed) để
    // nhất quán. data = [{label, opex, capex}]. compact=true bỏ nhãn số trên
    // cột (dùng cho biểu đồ nhỏ trong lưới nhiều-biểu-đồ để đỡ rối).
    const BUDGET2_OPEX_COLOR = '#0284c7', BUDGET2_CAPEX_COLOR = '#7c3aed';
    function budget2StackedOpexCapexChart(data, { compact = false, height = null } = {}) {
      const w = 460, h = height || (compact ? 150 : 210), padL = compact ? 34 : 44, padR = 10, padT = 16, padB = compact ? 22 : 30;
      const innerW = w - padL - padR, innerH = h - padT - padB;
      const max = Math.max(1, Math.ceil(Math.max(...data.map(d => d.opex + d.capex), 1) / 100) * 100);
      const gridN = compact ? 2 : 4;
      let grid = '';
      for (let i = 0; i <= gridN; i++) {
        const gy = padT + innerH - (innerH * i / gridN);
        grid += `<line x1="${padL}" x2="${w - padR}" y1="${gy}" y2="${gy}" stroke="#e5e7eb" stroke-width="1"/>`;
        if (!compact) grid += `<text x="${padL - 6}" y="${gy + 3}" text-anchor="end" font-size="9" fill="#9ca3af">${Math.round(max * i / gridN)}</text>`;
      }
      const slot = innerW / data.length;
      const barW = Math.min(slot * 0.5, compact ? 34 : 46);
      const bars = data.map((d, i) => {
        const cx = padL + slot * i + slot / 2;
        const x = cx - barW / 2;
        const total = d.opex + d.capex;
        const oh = innerH * (d.opex / max);
        const ch = innerH * (d.capex / max);
        const oy = padT + innerH - oh;
        // 2px khe hở giữa 2 đoạn chồng (mark spec dataviz) — CAPEX xếp TRÊN OPEX.
        const cy = oy - ch - (ch > 0 && oh > 0 ? 2 : 0);
        const totalLabelY = (ch > 0 ? cy : oy) - 5;
        return (d.opex > 0 ? `<rect x="${x.toFixed(1)}" y="${oy.toFixed(1)}" width="${barW.toFixed(1)}" height="${oh.toFixed(1)}" rx="3" fill="${BUDGET2_OPEX_COLOR}"/>` : '')
          + (d.capex > 0 ? `<rect x="${x.toFixed(1)}" y="${cy.toFixed(1)}" width="${barW.toFixed(1)}" height="${ch.toFixed(1)}" rx="3" fill="${BUDGET2_CAPEX_COLOR}"/>` : '')
          + (!compact && total > 0 ? `<text x="${cx.toFixed(1)}" y="${totalLabelY.toFixed(1)}" text-anchor="middle" font-size="9.5" font-weight="700" fill="#1f2937">${Math.round(total).toLocaleString('vi-VN')}</text>` : '')
          + `<text x="${cx.toFixed(1)}" y="${padT + innerH + (compact ? 13 : 15)}" text-anchor="middle" font-size="${compact ? 8.5 : 9}" fill="#6b7280">${escapeHtml(String(d.label))}</text>`;
      }).join('');
      return `<svg viewBox="0 0 ${w} ${h}" width="100%" role="img">${grid}${bars}</svg>`;
    }
    function budget2OpexCapexLegend() {
      const dot = c => `<span class="inline-block w-2.5 h-2.5 rounded-sm mr-1" style="background:${c}"></span>`;
      return `<span class="mr-3">${dot(BUDGET2_OPEX_COLOR)}OPEX</span><span>${dot(BUDGET2_CAPEX_COLOR)}CAPEX</span><span class="ml-3 text-gray-400">(chiều cao cả cột = Tổng)</span>`;
    }
    // (a)/(e) là lát cắt CỦA 1 NĂM — khi budget2SelectedYears() (năm chính +
    // các năm so sánh) có nhiều năm, lặp lại đúng 1 bộ card/năm (kỹ thuật
    // small-multiples, giống "Theo Tháng x Loại công ty"). (b)/(c)/(d) vốn đã
    // là biểu đồ SO SÁNH NHIỀU NĂM sẵn (1 cột/năm) nên giữ nguyên toàn bộ
    // lịch sử, chỉ đổi màu tô theo năm chính (đậm)/năm so sánh (nhạt) thay vì
    // cố định "năm hiện tại".
    function renderBudget2QuickReports() {
      const box = document.getElementById('budget2QuickReports');
      if (!box || !budget2ReportsData) return;
      const primaryYear = budget2PrimaryYear;
      const compareYears = budget2CompareYears;
      const years = budget2SelectedYears();
      const dot = c => `<span class="inline-block w-2.5 h-2.5 rounded-sm mr-1" style="background:${c}"></span>`;

      function groupByLabel(dataset, labelFn, year) {
        const rows = (dataset || []).filter(r => r.budgetYear === year);
        const map = new Map();
        rows.forEach(r => {
          const key = r.groupKey ?? 'null';
          if (!map.has(key)) map.set(key, { label: labelFn(r.groupKey), approved: 0, used: 0 });
          const agg = map.get(key);
          agg.approved += r.approved; agg.used += r.used;
        });
        return [...map.values()].filter(d => d.approved > 0 || d.used > 0).sort((a, b) => b.approved - a.approved);
      }

      // (a) Sử dụng vs Phê duyệt theo Công ty — 1 card/năm đã chọn
      const aCards = years.map(y => {
        const data = groupByLabel(budget2ReportsData.byCompany, gk => budget2CompanyName(gk) || '(Chưa gán công ty)', y).slice(0, 6);
        const totalApproved = data.reduce((s, d) => s + d.approved, 0);
        const totalUsed = data.reduce((s, d) => s + d.used, 0);
        const pct = totalApproved > 0 ? Math.round(totalUsed / totalApproved * 100) : 0;
        return card(`a. Sử dụng vs Ngân sách phê duyệt theo Công ty — năm ${y}`,
          data.length ? `Tổng ${formatMoney(totalUsed)} / ${formatMoney(totalApproved)} được duyệt (${pct}%)` : 'Chưa có dữ liệu năm này.',
          data.length ? budget2QuickGroupedChart(data) : '',
          `<span>${dot('#0284c7')}Ngân sách phê duyệt</span><span>${dot('#0d9488')}Đã sử dụng</span>`);
      });

      // (e) Sử dụng vs Phê duyệt theo Danh mục — 1 card/năm đã chọn
      const eCards = years.map(y => {
        const data = groupByLabel(budget2ReportsData.byCategory, gk => budget2CategoryLabel(gk) || '(Chưa gán danh mục)', y);
        return card(`e. Sử dụng vs Ngân sách phê duyệt theo Danh mục — năm ${y}`,
          data.length ? 'Tỷ trọng chi theo từng loại đối tượng mua/chi' : 'Chưa có dữ liệu năm này.',
          data.length ? budget2QuickGroupedChart(data) : '',
          `<span>${dot('#0284c7')}Ngân sách phê duyệt</span><span>${dot('#0d9488')}Đã sử dụng</span>`);
      });

      // (b)(c)(d) so sánh theo năm — dùng "total" (đã gộp toàn công ty), luôn
      // hiện TOÀN BỘ lịch sử năm có dữ liệu; năm chính tô đậm, (các) năm so
      // sánh tô nhạt hơn, còn lại tô xám.
      const usedByYear = budget2SumByYear('used');
      const approvedByYear = budget2SumByYear('approved');
      const proposedByYear = budget2SumByYear('proposed');
      // Lọc năm so sánh TRÙNG năm chính khỏi nhãn hiển thị (chỉ còn ý nghĩa
      // trong khối "Chi tiết theo Loại báo cáo đã chọn" bên dưới, nơi 2 vế có
      // thể cùng năm nhưng khác Loại báo cáo) — tránh hiện thừa "so với 2027"
      // ngay cạnh "Năm 2027".
      const otherCompareYears = compareYears.filter(y => y !== primaryYear);
      const yearsLabel = otherCompareYears.length ? `Năm ${primaryYear} (so với ${otherCompareYears.join(', ')})` : `Năm ${primaryYear}`;
      const legendFor = (color, compareColor) => `<span>${dot(color)}Năm ${primaryYear}</span>`
        + (compareYears.length ? `<span>${dot(compareColor)}Năm so sánh</span>` : '')
        + `<span>${dot('#c7ccd4')}Năm khác</span>`;

      const bcdRow = `<div class="grid grid-cols-1 lg:grid-cols-3 gap-3">`
        + (usedByYear.length
          ? card('b. Ngân sách sử dụng theo năm', `${yearsLabel} so với các năm khác · đơn vị tiền tệ hệ thống`,
              budget2QuickBarChart(usedByYear, '#0d9488', '#99f6e4', primaryYear, compareYears),
              legendFor('#0d9488', '#99f6e4'))
          : '')
        + (approvedByYear.length
          ? card('c. Ngân sách phê duyệt theo năm', `${yearsLabel} so với các năm khác · đơn vị tiền tệ hệ thống`,
              budget2QuickBarChart(approvedByYear, '#0284c7', '#7dd3fc', primaryYear, compareYears),
              legendFor('#0284c7', '#7dd3fc'))
          : '')
        + (proposedByYear.length
          ? card('d. Ngân sách đề xuất theo năm', `${yearsLabel} so với các năm khác · đơn vị tiền tệ hệ thống`,
              budget2QuickBarChart(proposedByYear, '#7c3aed', '#c4b5fd', primaryYear, compareYears),
              legendFor('#7c3aed', '#c4b5fd'))
          : '')
        + `</div>`;

      box.innerHTML =
        `<div class="grid grid-cols-1 lg:grid-cols-2 gap-3">${years.map((y, i) => aCards[i] + eCards[i]).join('')}</div>`
        + bcdRow;

      if (!usedByYear.length && !approvedByYear.length && !proposedByYear.length && aCards.every(c => c.includes('Chưa có dữ liệu')) && eCards.every(c => c.includes('Chưa có dữ liệu'))) {
        box.innerHTML = '<div class="text-xs text-gray-400 italic p-3 border rounded">Chưa có đủ dữ liệu để hiển thị báo cáo nhanh.</div>';
      }
    }

    const BUDGET2_MONTH_LABELS = Array.from({ length: 12 }, (_, i) => `T${i + 1}`);
    const BUDGET2_COMPANY_TYPE_ORDER = ['BRGGROUP', 'CTTV', 'KHAC'];
    // Tổng theo Năm cho 1 chỉ tiêu (proposed/approved/used) — dùng "total"
    // (đã gộp toàn công ty) — dùng chung cho cả "Bốn lát cắt nhanh" (b/c/d)
    // lẫn 3 tab báo cáo tách riêng theo giai đoạn (Đề xuất/Phê duyệt/Sử dụng).
    function budget2SumByYear(metric) {
      const map = new Map();
      (budget2ReportsData?.total || []).forEach(r => {
        if (!r.budgetYear) return;
        map.set(r.budgetYear, (map.get(r.budgetYear) || 0) + Number(r[metric] || 0));
      });
      return [...map.entries()].map(([y, v]) => ({ y, v })).sort((a, b) => a.y - b.y);
    }
    // Các hàm tính số liệu đa chiều (Loại công ty x Tháng x OPEX/CAPEX) dùng
    // CHUNG cho cả phần vẽ biểu đồ (renderBudget2CompanyTypeAndMonthReports)
    // và phần xuất Excel (exportBudget2OverviewReportXlsx) — tránh 2 nơi tính
    // trùng logic rồi lệch số liệu với nhau. Nguồn: budget2ReportsData
    // đã tải sẵn (byCompanyType + total, xem /api/budget2/reports).
    function budget2ByCompanyTypeOfYear(year) {
      return (budget2ReportsData?.byCompanyType || []).filter(r => r.budgetYear === year);
    }
    function budget2CompanyTypeTotalData(byCompanyTypeCur) {
      const map = new Map(BUDGET2_COMPANY_TYPE_ORDER.map(t => [t, { type: t, label: BUDGET2_COMPANY_TYPE_LABELS[t], proposed: 0, approved: 0 }]));
      byCompanyTypeCur.forEach(r => {
        const key = r.groupKey || 'KHAC';
        if (!map.has(key)) return;
        const agg = map.get(key);
        agg.approved += r.approved; agg.proposed += r.proposed;
      });
      return [...map.values()];
    }
    function budget2CompanyTypeOpexCapex(byCompanyTypeCur, metric) {
      const map = new Map(BUDGET2_COMPANY_TYPE_ORDER.map(t => [t, { type: t, label: BUDGET2_COMPANY_TYPE_LABELS[t], opex: 0, capex: 0 }]));
      byCompanyTypeCur.forEach(r => {
        const key = r.groupKey || 'KHAC';
        if (!map.has(key)) return;
        const agg = map.get(key);
        if (r.budgetType === 'CAPEX') agg.capex += Number(r[metric] || 0); else agg.opex += Number(r[metric] || 0);
      });
      return [...map.values()];
    }
    // Gộp mọi công ty (dùng "total", đã gộp sẵn toàn công ty theo tháng).
    function budget2MonthOpexCapex(year, metric) {
      const arr = BUDGET2_MONTH_LABELS.map(label => ({ label, opex: 0, capex: 0 }));
      (budget2ReportsData?.total || []).forEach(r => {
        if (r.budgetYear !== year || !r.budgetMonth) return;
        const bucket = arr[r.budgetMonth - 1];
        if (!bucket) return;
        if (r.budgetType === 'CAPEX') bucket.capex += Number(r[metric] || 0); else bucket.opex += Number(r[metric] || 0);
      });
      return arr;
    }
    function budget2MonthByCompanyTypeOpexCapex(byCompanyTypeCur, companyType, metric) {
      const arr = BUDGET2_MONTH_LABELS.map(label => ({ label, opex: 0, capex: 0 }));
      byCompanyTypeCur.forEach(r => {
        const key = r.groupKey || 'KHAC';
        if (key !== companyType || !r.budgetMonth) return;
        const bucket = arr[r.budgetMonth - 1];
        if (!bucket) return;
        if (r.budgetType === 'CAPEX') bucket.capex += Number(r[metric] || 0); else bucket.opex += Number(r[metric] || 0);
      });
      return arr;
    }
    // So sánh Công ty thành viên (CTTV) / BRG Group / Khác theo TỪNG danh mục
    // (loại dịch vụ sử dụng) — dimension mới byCompanyTypeCategory (groupKey
    // dạng "LOẠI_CÔNG_TY::MÃ_DANH_MỤC", xem /api/budget2/reports server.js).
    function budget2ByCompanyTypeCategoryOfYear(year) {
      return (budget2ReportsData?.byCompanyTypeCategory || []).filter(r => r.budgetYear === year);
    }
    function budget2CategoryBreakdownForCompanyType(curRows, companyType, metric) {
      const map = new Map();
      curRows.forEach(r => {
        const [ct, cat] = String(r.groupKey || 'KHAC::KHAC').split('::');
        if (ct !== companyType) return;
        const key = cat || 'KHAC';
        map.set(key, (map.get(key) || 0) + Number(r[metric] || 0));
      });
      return [...map.entries()]
        .map(([code, v]) => ({ label: budget2CategoryLabel(code) || code, v }))
        .filter(d => d.v > 0)
        .sort((a, b) => b.v - a.v);
    }
    // Biểu đồ cột đơn giản 1 màu, nhãn tự do (không phải năm) — dùng cho
    // "Theo Loại công ty × Danh mục" (mỗi danh mục 1 cột) vì không cần phân
    // biệt năm chính/năm so sánh như budget2QuickBarChart.
    function budget2SimpleBarChart(series, color) {
      const w = 460, h = 190, padL = 40, padR = 10, padT = 14, padB = 32;
      const innerW = w - padL - padR, innerH = h - padT - padB;
      const max = Math.max(1, Math.ceil(Math.max(...series.map(d => d.v), 1) / 100) * 100);
      const gridN = 4;
      let grid = '';
      for (let i = 0; i <= gridN; i++) {
        const gy = padT + innerH - (innerH * i / gridN);
        grid += `<line x1="${padL}" x2="${w - padR}" y1="${gy}" y2="${gy}" stroke="#e5e7eb" stroke-width="1"/>`;
        grid += `<text x="${padL - 6}" y="${gy + 3}" text-anchor="end" font-size="9" fill="#9ca3af">${Math.round(max * i / gridN)}</text>`;
      }
      const bw = innerW / series.length * 0.5;
      const bars = series.map((d, i) => {
        const slot = innerW / series.length;
        const x = padL + slot * i + (slot - bw) / 2;
        const bh = innerH * (d.v / max);
        const y = padT + innerH - bh;
        return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="3" fill="${color}"/>`
          + `<text x="${(x + bw / 2).toFixed(1)}" y="${(y - 5).toFixed(1)}" text-anchor="middle" font-size="9" font-weight="700" fill="#1f2937">${Math.round(d.v).toLocaleString('vi-VN')}</text>`
          + `<text x="${(x + bw / 2).toFixed(1)}" y="${padT + innerH + 15}" text-anchor="middle" font-size="8.5" fill="#6b7280">${escapeHtml(String(d.label))}</text>`;
      }).join('');
      return `<svg viewBox="0 0 ${w} ${h}" width="100%" role="img">${grid}${bars}</svg>`;
    }

    // (Minh bạch Phạm vi Ngân sách) Banner cảnh báo khi báo cáo đang bị thu
    // hẹp theo Phạm vi Ngân sách gán cho tài khoản đang xem — xem scopeInfo
    // trả về từ GET /api/budget2/reports (server.js). Trước đây 1 tài khoản
    // có Phạm vi (VD chỉ xem được 1 Công ty/Phòng ban) thấy báo cáo trống sẽ
    // không biết là do phạm vi hay do thật sự chưa có số liệu — dễ tưởng lầm
    // là lỗi hệ thống dù danh sách đầy đủ (do người khác xem, không bị giới
    // hạn phạm vi) lại có số liệu.
    function budget2ReportScopeBannerHtml() {
      const info = budget2ReportsData && budget2ReportsData.scopeInfo;
      if (!info) return '';
      const typeLabel = info.type === 'COMPANY' ? 'Công ty' : 'Phòng/Ban/Khối';
      return `<div class="bg-amber-50 border border-amber-200 text-amber-800 text-xs rounded-lg px-3 py-2">
        ⚠️ Báo cáo này đang CHỈ tính theo <strong>Phạm vi Ngân sách</strong> được gán cho tài khoản của bạn — ${typeLabel}: <strong>${escapeHtml(info.label || ('#' + info.id))}</strong>. Nếu thấy thiếu số liệu so với danh sách đầy đủ, đó là do phạm vi này (liên hệ Quản trị viên nếu cần xem toàn bộ dữ liệu).
      </div>`;
    }

    // Báo cáo theo Loại công ty + theo Tháng (đa chiều: Loại công ty x Tháng x
    // OPEX/CAPEX) — mỗi năm trong budget2SelectedYears() được lặp lại thành 1
    // khối riêng (nhãn rõ năm), để nguyên vẹn 3 phần con Theo Loại công
    // ty/Theo Tháng/Theo Tháng x Loại công ty giống bản gốc 1-năm trước đây.
    // "Tổng" luôn = chiều cao cả cột chồng OPEX+CAPEX (xem
    // budget2StackedOpexCapexChart) — không vẽ thêm 1 cột "Tổng" riêng vì đó
    // là số thừa (suy ra được từ 2 cột kia), tránh 1 chart có quá nhiều cột.
    function card(title, sub, chartHtml, legendHtml) {
      return `<div class="bg-white border rounded-lg p-3">
        <h4 class="text-sm font-bold text-gray-800">${title}</h4>
        <div class="text-[11px] text-gray-500 mb-2">${sub}</div>
        ${chartHtml || '<div class="text-xs text-gray-400 italic p-3">Chưa có dữ liệu.</div>'}
        <div class="flex flex-wrap gap-1 text-[11px] text-gray-600 mt-1">${legendHtml || ''}</div>
      </div>`;
    }
    function budget2CompanyTypeMonthReportBlockForYear(year) {
      const dot = c => `<span class="inline-block w-2.5 h-2.5 rounded-sm mr-1" style="background:${c}"></span>`;
      const byCompanyTypeCur = budget2ByCompanyTypeOfYear(year);

      const companyTypeTotalData = budget2CompanyTypeTotalData(byCompanyTypeCur).map(d => ({ ...d, used: 0 }));
      const hasCompanyTypeTotal = companyTypeTotalData.some(d => d.approved > 0 || d.proposed > 0);

      const companyTypeApprovedOC = budget2CompanyTypeOpexCapex(byCompanyTypeCur, 'approved');
      const companyTypeProposedOC = budget2CompanyTypeOpexCapex(byCompanyTypeCur, 'proposed');

      const monthProposedOC = budget2MonthOpexCapex(year, 'proposed');
      const monthApprovedOC = budget2MonthOpexCapex(year, 'approved');

      function smallMultiplesRow(stageLabel, metric) {
        const charts = BUDGET2_COMPANY_TYPE_ORDER.map(t => {
          const data = budget2MonthByCompanyTypeOpexCapex(byCompanyTypeCur, t, metric);
          const hasData = data.some(d => d.opex > 0 || d.capex > 0);
          return `<div class="border rounded p-2">
            <div class="text-xs font-bold text-gray-700 mb-1">${escapeHtml(BUDGET2_COMPANY_TYPE_LABELS[t])}</div>
            ${hasData ? budget2StackedOpexCapexChart(data, { compact: true }) : '<div class="text-[11px] text-gray-400 italic p-2">Chưa có dữ liệu.</div>'}
          </div>`;
        }).join('');
        return `<div>
          <div class="text-xs font-semibold text-gray-600 mb-1.5">${stageLabel}</div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">${charts}</div>
        </div>`;
      }

      return `<div class="border-2 border-teal-100 rounded-xl p-3 space-y-3">
        <h3 class="text-sm font-bold text-teal-800">Năm ${year}</h3>
        <div data-subtab-panel="budgetMulti:company">
          <h4 class="text-xs font-semibold text-gray-600 mb-2">Theo Loại công ty</h4>
          <div class="grid grid-cols-1 lg:grid-cols-3 gap-3">
            ${card('Tổng ngân sách theo Loại công ty', 'Đề xuất vs Phê duyệt', hasCompanyTypeTotal ? budget2QuickGroupedChart(companyTypeTotalData.map(d => ({ label: d.label, approved: d.approved, used: d.proposed }))) : '', `<span>${dot('#0284c7')}Ngân sách phê duyệt</span><span>${dot('#0d9488')}Ngân sách đề xuất</span>`)}
            ${card('Ngân sách Phê duyệt theo Loại công ty', 'Tách OPEX/CAPEX — chiều cao cột = Tổng', companyTypeApprovedOC.some(d => d.opex || d.capex) ? budget2StackedOpexCapexChart(companyTypeApprovedOC) : '', budget2OpexCapexLegend())}
            ${card('Ngân sách Đề xuất theo Loại công ty', 'Tách OPEX/CAPEX — chiều cao cột = Tổng', companyTypeProposedOC.some(d => d.opex || d.capex) ? budget2StackedOpexCapexChart(companyTypeProposedOC) : '', budget2OpexCapexLegend())}
          </div>
        </div>
        <div data-subtab-panel="budgetMulti:month">
          <h4 class="text-xs font-semibold text-gray-600 mb-2">Theo Tháng</h4>
          <div class="grid grid-cols-1 lg:grid-cols-2 gap-3">
            ${card('Ngân sách Đề xuất theo Tháng', 'Tách OPEX/CAPEX — chiều cao cột = Tổng', monthProposedOC.some(d => d.opex || d.capex) ? budget2StackedOpexCapexChart(monthProposedOC) : '', budget2OpexCapexLegend())}
            ${card('Ngân sách Phê duyệt theo Tháng', 'Tách OPEX/CAPEX — chiều cao cột = Tổng', monthApprovedOC.some(d => d.opex || d.capex) ? budget2StackedOpexCapexChart(monthApprovedOC) : '', budget2OpexCapexLegend())}
          </div>
        </div>
        <div data-subtab-panel="budgetMulti:cross">
          <h4 class="text-xs font-semibold text-gray-600 mb-2">Theo Tháng × Loại công ty</h4>
          <div class="text-[11px] text-gray-500 mb-2">${budget2OpexCapexLegend()}</div>
          <div class="space-y-3">
            ${smallMultiplesRow('Ngân sách Đề xuất', 'proposed')}
            ${smallMultiplesRow('Ngân sách Phê duyệt', 'approved')}
          </div>
        </div>
      </div>`;
    }
    function renderBudget2CompanyTypeAndMonthReports() {
      const box = document.getElementById('budget2CompanyTypeMonthReports');
      if (!box || !budget2ReportsData) return;
      box.innerHTML = budget2SelectedYears().map(y => budget2CompanyTypeMonthReportBlockForYear(y)).join('');
      // Các khối vừa vẽ lại chưa có trạng thái ẩn/hiện — áp lại tab đang chọn.
      switchSubTab('budgetMulti', activeSubTab('budgetMulti'));
    }

    // --- Chi tiết theo Loại báo cáo đã chọn (thay thế hẳn 3 tab Đề
    // xuất/Phê duyệt/Sử dụng cũ) --- Mỗi "vế" (năm chính/năm so sánh) nay
    // mang theo đúng 1 cặp (Năm, Loại báo cáo) ĐỘC LẬP — khác tab cũ (cố định
    // 1 chỉ tiêu, dùng chung bộ năm chính/so sánh của "Tổng hợp"). Năm so
    // sánh vẫn tái dùng budget2CompareYears (mảng nhiều năm) nhưng chỉ lấy
    // PHẦN TỬ ĐẦU TIÊN làm "vế so sánh" — khớp đúng ý UI (1 select Loại báo
    // cáo so sánh, không phải nhiều).
    const BUDGET2_STAGE_METRIC = { propose: 'proposed', approved: 'approved', used: 'used' };
    const BUDGET2_STAGE_LABEL = { propose: 'đề xuất', approved: 'phê duyệt', used: 'sử dụng' };
    const BUDGET2_STAGE_VN = { propose: 'Đề xuất', approved: 'Phê duyệt', used: 'Sử dụng' };
    const BUDGET2_STAGE_DB = { propose: 'PROPOSED', approved: 'APPROVED', used: 'USED' };
    const BUDGET2_STAGE_COLOR = { propose: ['#7c3aed', '#c4b5fd'], approved: ['#0284c7', '#7dd3fc'], used: ['#0d9488', '#99f6e4'] };
    function budget2FlexSide() {
      const compareYear = budget2CompareYears.length ? budget2CompareYears[0] : null;
      return {
        primary: { year: budget2PrimaryYear, stage: budget2PrimaryStage },
        compare: compareYear != null ? { year: compareYear, stage: budget2CompareStage } : null
      };
    }
    function budget2FlexSideLabel(side) { return `${BUDGET2_STAGE_VN[side.stage]} ${side.year}`; }
    // Biểu đồ cột so sánh 2 "vế" (Năm+Loại báo cáo) KHÁC nhau tùy ý — không
    // thể dùng budget2QuickBarChart (giả định cả trục hoành đều CÙNG 1 chỉ
    // tiêu) vì ở đây primary/compare có thể khác cả Loại báo cáo lẫn Năm, mỗi
    // cột cần màu + nhãn riêng của chính nó.
    function budget2PairBarChart(bars) {
      const w = 460, h = 190, padL = 40, padR = 10, padT = 14, padB = 32;
      const innerW = w - padL - padR, innerH = h - padT - padB;
      const max = Math.max(1, Math.ceil(Math.max(...bars.map(d => d.v), 1) / 100) * 100);
      const gridN = 4;
      let grid = '';
      for (let i = 0; i <= gridN; i++) {
        const gy = padT + innerH - (innerH * i / gridN);
        grid += `<line x1="${padL}" x2="${w - padR}" y1="${gy}" y2="${gy}" stroke="#e5e7eb" stroke-width="1"/>`;
        grid += `<text x="${padL - 6}" y="${gy + 3}" text-anchor="end" font-size="9" fill="#9ca3af">${Math.round(max * i / gridN)}</text>`;
      }
      const bw = innerW / bars.length * 0.4;
      const barsHtml = bars.map((d, i) => {
        const slot = innerW / bars.length;
        const x = padL + slot * i + (slot - bw) / 2;
        const bh = innerH * (d.v / max);
        const y = padT + innerH - bh;
        return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="3" fill="${d.color}"/>`
          + `<text x="${(x + bw / 2).toFixed(1)}" y="${(y - 5).toFixed(1)}" text-anchor="middle" font-size="10" font-weight="700" fill="#1f2937">${Math.round(d.v).toLocaleString('vi-VN')}</text>`
          + `<text x="${(x + bw / 2).toFixed(1)}" y="${padT + innerH + 15}" text-anchor="middle" font-size="9" fill="#6b7280">${escapeHtml(d.label)}</text>`;
      }).join('');
      return `<svg viewBox="0 0 ${w} ${h}" width="100%" role="img">${grid}${barsHtml}</svg>`;
    }
    function flexStageCard(title, sub, chartHtml, legendHtml, chartKey) {
      return `<div class="bg-white border rounded-lg p-3">
        <div class="flex justify-between items-start gap-2">
          <h4 class="text-sm font-bold text-gray-800">${title}</h4>
          <button ${dc('exportBudget2FlexChartXlsx', chartKey)} class="text-[10px] font-semibold text-teal-700 bg-teal-50 border border-teal-200 rounded px-1.5 py-0.5 hover:bg-teal-100 whitespace-nowrap flex-none">📤 Xuất</button>
        </div>
        <div class="text-[11px] text-gray-500 mb-2">${sub}</div>
        ${chartHtml || '<div class="text-xs text-gray-400 italic p-3">Chưa có dữ liệu.</div>'}
        <div class="flex flex-wrap gap-1 text-[11px] text-gray-600 mt-1">${legendHtml || ''}</div>
      </div>`;
    }
    function renderBudget2FlexStageReport() {
      const box = document.getElementById('budget2FlexStageReportBody');
      if (!box || !budget2ReportsData) return;
      const { primary, compare } = budget2FlexSide();
      const dot = c => `<span class="inline-block w-2.5 h-2.5 rounded-sm mr-1" style="background:${c}"></span>`;
      const primaryColor = BUDGET2_STAGE_COLOR[primary.stage][0];
      const compareColor = compare ? BUDGET2_STAGE_COLOR[compare.stage][0] : null;
      const primaryLabel = budget2FlexSideLabel(primary);
      const compareLabel = compare ? budget2FlexSideLabel(compare) : null;
      const gridCls = compare ? 'grid-cols-1 lg:grid-cols-2' : 'grid-cols-1';

      // 1. Tổng ngân sách theo lựa chọn
      const totalOf = side => budget2SumByYear(BUDGET2_STAGE_METRIC[side.stage]).find(d => d.y === side.year)?.v || 0;
      const totalBars = [{ label: primaryLabel, v: totalOf(primary), color: primaryColor }];
      if (compare) totalBars.push({ label: compareLabel, v: totalOf(compare), color: compareColor });
      const totalCard = flexStageCard('Tổng ngân sách theo lựa chọn', 'So sánh đúng Năm + Loại báo cáo đang chọn ở bộ lọc phía trên',
        budget2PairBarChart(totalBars),
        `<span>${dot(primaryColor)}${primaryLabel}</span>` + (compare ? `<span>${dot(compareColor)}${compareLabel}</span>` : ''),
        'total');

      // 2. Theo Tháng
      function monthBlock(side) {
        const data = budget2MonthOpexCapex(side.year, BUDGET2_STAGE_METRIC[side.stage]);
        return `<div>
          <div class="text-xs font-semibold text-gray-600 mb-1.5">${budget2FlexSideLabel(side)}</div>
          ${data.some(d => d.opex || d.capex) ? budget2StackedOpexCapexChart(data) : '<div class="text-[11px] text-gray-400 italic p-2">Chưa có dữ liệu.</div>'}
        </div>`;
      }
      const monthCard = `<div class="bg-white border rounded-lg p-3">
        <div class="flex justify-between items-start gap-2">
          <h4 class="text-sm font-bold text-gray-800">Theo Tháng</h4>
          <button ${dc('exportBudget2FlexChartXlsx', 'month')} class="text-[10px] font-semibold text-teal-700 bg-teal-50 border border-teal-200 rounded px-1.5 py-0.5 hover:bg-teal-100 whitespace-nowrap flex-none">📤 Xuất</button>
        </div>
        <div class="text-[11px] text-gray-500 mb-2">${budget2OpexCapexLegend()}</div>
        <div class="grid ${gridCls} gap-3">${monthBlock(primary)}${compare ? monthBlock(compare) : ''}</div>
      </div>`;

      // 3. Theo Loại công ty (OPEX/CAPEX)
      function ctBlock(side) {
        const data = budget2CompanyTypeOpexCapex(budget2ByCompanyTypeOfYear(side.year), BUDGET2_STAGE_METRIC[side.stage]);
        return `<div>
          <div class="text-xs font-semibold text-gray-600 mb-1.5">${budget2FlexSideLabel(side)}</div>
          ${data.some(d => d.opex || d.capex) ? budget2StackedOpexCapexChart(data) : '<div class="text-[11px] text-gray-400 italic p-2">Chưa có dữ liệu.</div>'}
        </div>`;
      }
      const ctCard = `<div class="bg-white border rounded-lg p-3">
        <div class="flex justify-between items-start gap-2">
          <h4 class="text-sm font-bold text-gray-800">Theo Loại công ty</h4>
          <button ${dc('exportBudget2FlexChartXlsx', 'companyType')} class="text-[10px] font-semibold text-teal-700 bg-teal-50 border border-teal-200 rounded px-1.5 py-0.5 hover:bg-teal-100 whitespace-nowrap flex-none">📤 Xuất</button>
        </div>
        <div class="text-[11px] text-gray-500 mb-2">${budget2OpexCapexLegend()}</div>
        <div class="grid ${gridCls} gap-3">${ctBlock(primary)}${compare ? ctBlock(compare) : ''}</div>
      </div>`;

      // 4. Theo Loại công ty × Danh mục
      function catBlock(side) {
        const cur = budget2ByCompanyTypeCategoryOfYear(side.year);
        const color = BUDGET2_STAGE_COLOR[side.stage][0];
        const sub = BUDGET2_COMPANY_TYPE_ORDER.map(t => {
          const data = budget2CategoryBreakdownForCompanyType(cur, t, BUDGET2_STAGE_METRIC[side.stage]);
          return `<div class="border rounded p-2">
            <div class="text-xs font-bold text-gray-700 mb-1">${escapeHtml(BUDGET2_COMPANY_TYPE_LABELS[t])}</div>
            ${data.length ? budget2SimpleBarChart(data, color) : '<div class="text-[11px] text-gray-400 italic p-2">Chưa có dữ liệu.</div>'}
          </div>`;
        }).join('');
        return `<div>
          <div class="text-xs font-semibold text-gray-600 mb-1.5">${budget2FlexSideLabel(side)}</div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">${sub}</div>
        </div>`;
      }
      const catCard = `<div class="bg-white border rounded-lg p-3">
        <div class="flex justify-between items-start gap-2">
          <h4 class="text-sm font-bold text-gray-800">Theo Loại công ty × Danh mục</h4>
          <button ${dc('exportBudget2FlexChartXlsx', 'category')} class="text-[10px] font-semibold text-teal-700 bg-teal-50 border border-teal-200 rounded px-1.5 py-0.5 hover:bg-teal-100 whitespace-nowrap flex-none">📤 Xuất</button>
        </div>
        <div class="text-[11px] text-gray-500 mb-2">So sánh BRG Group / CTTV / Khác theo từng loại dịch vụ sử dụng</div>
        <div class="space-y-3">${catBlock(primary)}${compare ? catBlock(compare) : ''}</div>
      </div>`;

      box.innerHTML = `
        <div class="grid grid-cols-1 lg:grid-cols-2 gap-3">${totalCard}${monthCard}</div>
        <div class="grid grid-cols-1 lg:grid-cols-2 gap-3 mt-3">${ctCard}${catCard}</div>`;
    }
    // Dữ liệu xuất Excel cho ĐÚNG 1 lát cắt (chartKey), cả 2 vế primary/compare
    // đang chọn — dùng chung bởi cả xuất lẻ (exportBudget2FlexChartXlsx) lẫn
    // xuất gộp (exportBudget2FlexReportXlsx), đảm bảo số liệu trong file luôn
    // khớp đúng số đang hiển thị trên biểu đồ (tính từ cùng 1 hàm nguồn).
    function budget2FlexChartExportSheet(chartKey) {
      const { primary, compare } = budget2FlexSide();
      const sides = compare ? [primary, compare] : [primary];
      if (chartKey === 'total') {
        return { name: 'Tổng theo lựa chọn', header: ['Năm', 'Loại báo cáo', 'Tổng tiền'],
          rows: sides.map(s => [s.year, BUDGET2_STAGE_VN[s.stage], budget2SumByYear(BUDGET2_STAGE_METRIC[s.stage]).find(d => d.y === s.year)?.v || 0]) };
      }
      if (chartKey === 'month') {
        return { name: 'Theo Tháng', header: ['Năm', 'Loại báo cáo', 'Tháng', 'OPEX', 'CAPEX', 'Tổng'],
          rows: sides.flatMap(s => budget2MonthOpexCapex(s.year, BUDGET2_STAGE_METRIC[s.stage]).map(d => [s.year, BUDGET2_STAGE_VN[s.stage], d.label, d.opex, d.capex, d.opex + d.capex])) };
      }
      if (chartKey === 'companyType') {
        return { name: 'Theo Loại công ty', header: ['Năm', 'Loại báo cáo', 'Loại công ty', 'OPEX', 'CAPEX', 'Tổng'],
          rows: sides.flatMap(s => budget2CompanyTypeOpexCapex(budget2ByCompanyTypeOfYear(s.year), BUDGET2_STAGE_METRIC[s.stage]).map(d => [s.year, BUDGET2_STAGE_VN[s.stage], d.label, d.opex, d.capex, d.opex + d.capex])) };
      }
      // category
      const rows = [];
      sides.forEach(s => {
        const cur = budget2ByCompanyTypeCategoryOfYear(s.year);
        BUDGET2_COMPANY_TYPE_ORDER.forEach(t => {
          budget2CategoryBreakdownForCompanyType(cur, t, BUDGET2_STAGE_METRIC[s.stage]).forEach(d => rows.push([s.year, BUDGET2_STAGE_VN[s.stage], BUDGET2_COMPANY_TYPE_LABELS[t], d.label, d.v]));
        });
      });
      return { name: 'Theo Loại công ty x Danh mục', header: ['Năm', 'Loại báo cáo', 'Loại công ty', 'Danh mục', 'Tổng tiền'], rows };
    }
    async function exportBudget2FlexChartXlsx(chartKey) {
      if (!budget2ReportsData) return showToast('Chưa có dữ liệu báo cáo để xuất.', 'warning');
      const sheet = budget2FlexChartExportSheet(chartKey);
      if (!sheet.rows.length) return showToast('Chưa có dữ liệu để xuất cho lát cắt này.', 'warning');
      await downloadMultiSheetXlsxFile(`bao_cao_ngan_sach_theo_loai_${budget2PrimaryYear}.xlsx`, [sheet]);
    }
    async function exportBudget2FlexReportXlsx() {
      if (!budget2ReportsData) return showToast('Chưa có dữ liệu báo cáo để xuất.', 'warning');
      const sheets = ['total', 'month', 'companyType', 'category'].map(budget2FlexChartExportSheet);
      await downloadMultiSheetXlsxFile(`bao_cao_ngan_sach_theo_loai_tong_hop_${budget2PrimaryYear}.xlsx`, sheets);
    }

    // Xuất TOÀN BỘ báo cáo tổng quan (Bốn lát cắt nhanh a-e + Báo cáo đa chiều
    // Loại công ty/Tháng/OPEX-CAPEX) thành 1 file Excel — nhiều sheet, mỗi
    // sheet ứng với 1 lát cắt, có cột "Năm" khi báo cáo trải nhiều năm. CỐ Ý
    // TÁCH RIÊNG với nút "Xuất Excel báo cáo" ở "Tra cứu chi tiết" (biến
    // budget2ReportExport, hàm exportBudget2ReportXlsx) — 2 export không lẫn
    // vào nhau. Dùng lại đúng các hàm tính số liệu của
    // renderBudget2QuickReports/renderBudget2CompanyTypeAndMonthReports nên
    // số trong file luôn khớp với số trên các biểu đồ, lặp qua từng năm trong
    // budget2SelectedYears() đang chọn (b/c/d gộp mọi năm có dữ liệu, đúng như
    // trên biểu đồ vốn luôn hiện toàn bộ lịch sử).
    async function exportBudget2OverviewReportXlsx() {
      if (!budget2ReportsData) return showToast('Chưa có dữ liệu báo cáo để xuất.', 'warning');
      const years = budget2SelectedYears();
      const typeLabel = t => BUDGET2_COMPANY_TYPE_LABELS[t] || t;

      // --- Bốn lát cắt nhanh ---
      function groupByLabelRows(dataset, labelFn, year) {
        const rows = (dataset || []).filter(r => r.budgetYear === year);
        const map = new Map();
        rows.forEach(r => {
          const key = r.groupKey ?? 'null';
          if (!map.has(key)) map.set(key, { label: labelFn(r.groupKey), approved: 0, used: 0 });
          const agg = map.get(key);
          agg.approved += r.approved; agg.used += r.used;
        });
        return [...map.values()].filter(d => d.approved > 0 || d.used > 0).sort((a, b) => b.approved - a.approved);
      }
      const sheetByCompany = {
        name: 'a. Theo Công ty',
        header: ['Năm', 'Công ty', 'Ngân sách phê duyệt', 'Đã sử dụng'],
        rows: years.flatMap(y => groupByLabelRows(budget2ReportsData.byCompany, gk => budget2CompanyName(gk) || '(Chưa gán công ty)', y).map(d => [y, d.label, d.approved, d.used]))
      };
      function sumByYear(metric) {
        const map = new Map();
        (budget2ReportsData.total || []).forEach(r => {
          if (!r.budgetYear) return;
          map.set(r.budgetYear, (map.get(r.budgetYear) || 0) + Number(r[metric] || 0));
        });
        return [...map.entries()].sort((a, b) => a[0] - b[0]);
      }
      const usedByYear = new Map(sumByYear('used'));
      const approvedByYear = new Map(sumByYear('approved'));
      const proposedByYear = new Map(sumByYear('proposed'));
      const allHistoryYears = [...new Set([...usedByYear.keys(), ...approvedByYear.keys(), ...proposedByYear.keys()])].sort((a, b) => a - b);
      const sheetByYear = {
        name: 'b-c-d. Theo Năm',
        header: ['Năm', 'Sử dụng', 'Phê duyệt', 'Đề xuất'],
        rows: allHistoryYears.map(y => [y, usedByYear.get(y) || 0, approvedByYear.get(y) || 0, proposedByYear.get(y) || 0])
      };
      const sheetByCategory = {
        name: 'e. Theo Danh mục',
        header: ['Năm', 'Danh mục', 'Ngân sách phê duyệt', 'Đã sử dụng'],
        rows: years.flatMap(y => groupByLabelRows(budget2ReportsData.byCategory, gk => budget2CategoryLabel(gk) || '(Chưa gán danh mục)', y).map(d => [y, d.label, d.approved, d.used]))
      };

      // --- Báo cáo đa chiều (Loại công ty / Tháng / OPEX-CAPEX) ---
      const sheetCompanyTypeTotal = {
        name: 'Loại công ty - Tổng',
        header: ['Năm', 'Loại công ty', 'Ngân sách đề xuất', 'Ngân sách phê duyệt'],
        rows: years.flatMap(y => budget2CompanyTypeTotalData(budget2ByCompanyTypeOfYear(y)).map(d => [y, d.label, d.proposed, d.approved]))
      };
      const sheetCompanyTypeOC = {
        name: 'Loại công ty - OPEX-CAPEX',
        header: ['Năm', 'Loại công ty', 'Giai đoạn', 'OPEX', 'CAPEX', 'Tổng'],
        rows: years.flatMap(y => {
          const cur = budget2ByCompanyTypeOfYear(y);
          return [
            ...budget2CompanyTypeOpexCapex(cur, 'proposed').map(d => [y, d.label, 'Đề xuất', d.opex, d.capex, d.opex + d.capex]),
            ...budget2CompanyTypeOpexCapex(cur, 'approved').map(d => [y, d.label, 'Phê duyệt', d.opex, d.capex, d.opex + d.capex]),
          ];
        })
      };
      const sheetMonthOC = {
        name: 'Theo Tháng - OPEX-CAPEX',
        header: ['Năm', 'Tháng', 'Giai đoạn', 'OPEX', 'CAPEX', 'Tổng'],
        rows: years.flatMap(y => [
          ...budget2MonthOpexCapex(y, 'proposed').map(d => [y, d.label, 'Đề xuất', d.opex, d.capex, d.opex + d.capex]),
          ...budget2MonthOpexCapex(y, 'approved').map(d => [y, d.label, 'Phê duyệt', d.opex, d.capex, d.opex + d.capex]),
        ])
      };
      const sheetMonthByType = {
        name: 'Theo Tháng x Loại công ty',
        header: ['Năm', 'Tháng', 'Loại công ty', 'Giai đoạn', 'OPEX', 'CAPEX', 'Tổng'],
        rows: years.flatMap(y => {
          const cur = budget2ByCompanyTypeOfYear(y);
          const rows = [];
          ['proposed', 'approved'].forEach(metric => {
            const stageLabel = metric === 'proposed' ? 'Đề xuất' : 'Phê duyệt';
            BUDGET2_COMPANY_TYPE_ORDER.forEach(t => {
              budget2MonthByCompanyTypeOpexCapex(cur, t, metric).forEach(d => {
                rows.push([y, d.label, typeLabel(t), stageLabel, d.opex, d.capex, d.opex + d.capex]);
              });
            });
          });
          return rows;
        })
      };

      const yearsTag = years.length > 1 ? `${years[0]}-${years[years.length - 1]}` : String(years[0]);
      await downloadMultiSheetXlsxFile(`bao_cao_tong_quan_ngan_sach_${yearsTag}.xlsx`,
        [sheetByCompany, sheetByYear, sheetByCategory, sheetCompanyTypeTotal, sheetCompanyTypeOC, sheetMonthOC, sheetMonthByType]);
    }

    // ============================================================
    // Báo cáo "kiểu mẫu CNTT" (Dự trù chi phí CNTT) — 3 sheet phỏng theo mẫu
    // Excel cũ của Trung Tâm CNTT (yêu cầu người dùng, kèm file mẫu đính kèm):
    //   1. "Chi tiết theo hạng mục" — từng dòng ngân sách, gộp theo Danh mục,
    //      đối chiếu Ngân sách vs Thực hiện của 2 năm liền kề.
    //   2. "Chi phí theo đơn vị" — ma trận Công ty/Đơn vị x Danh mục, 1 năm
    //      (năm chính), nguồn Ngân sách đề xuất.
    //   3. "Tổng hợp" — theo Danh mục, theo Loại chi phí (OPEX/CAPEX), theo
    //      Tháng, đối chiếu Ngân sách vs Thực hiện của 2 năm liền kề + tỷ
    //      trọng (%).
    // QUYẾT ĐỊNH PHẠM VI (đã hỏi người dùng trước khi làm, xem hội thoại):
    //   - "Ngân sách" = stage PROPOSED (Ngân sách đề xuất), KHÔNG phải
    //     APPROVED — đúng theo yêu cầu "dự kiến lấy từ ngân sách đề xuất".
    //   - "Thực hiện" = stage USED, CHỈ tính mục CON (parentId khác null —
    //     mục cha chỉ là khung mirror dòng Phê duyệt, chưa chắc đã chi thật).
    //   - Cả 2 đều loại trạng thái DRAFT (nháp chưa gửi duyệt), giống hệt quy
    //     ước đã dùng ở /api/budget2/reports (server.js).
    //   - BỎ chiều "Nhóm sử dụng" (Người dùng/Hệ thống) — không có trong dữ
    //     liệu hệ thống, người dùng đã xác nhận bỏ qua.
    //   - Danh mục dùng ĐÚNG danh mục hệ thống đang cấu hình (budget2DB.
    //     categories, Hệ thống > Quản lý danh mục) — KHÔNG ép về 6 tên cũ
    //     của file mẫu.
    //   - "Loại license" lấy qua liên kết MỚI budget2_lines.software_id (chọn
    //     khi Danh mục = Phần mềm, xem budget2LineSoftware) — "—" nếu dòng
    //     không liên kết phần mềm nào. "Ý kiến KTT" bỏ hẳn (không có trong hệ
    //     thống, để KTT tự ghi tay sau khi nhận file — người dùng đã xác nhận).
    //   - "Thời hạn Tháng/Năm" ở file mẫu thực chất trùng ý nghĩa với
    //     budget_month/budget_year đã có sẵn — không cần thêm trường mới.

    // 2 năm đối chiếu: luôn lấy budget2PrimaryYear làm 1 mốc, mốc còn lại là
    // năm so sánh ĐẦU TIÊN đang chọn (nếu có — người dùng đã chủ động bấm chip
    // "Năm so sánh"). BUG ĐÃ SỬA: trước đây khi chưa bấm chip nào, mặc định
    // suy diễn "primaryYear + 1" — 1 năm TƯƠNG LAI thường KHÔNG có dữ liệu
    // thật (toàn số 0, gây hiểu lầm là lỗi báo cáo — đúng phản ánh của người
    // dùng: chọn Năm ngân sách 2027, báo cáo tự so sánh với 2028 dù chưa từng
    // chọn và 2028 chưa có số liệu gì). Nay mặc định chọn năm KHÁC gần
    // primaryYear nhất trong số các năm THỰC SỰ CÓ dữ liệu
    // (budget2AllYearsPresent()) — đúng ý "so với năm thực tế gần nhất", chỉ
    // lùi về primaryYear-1 (năm trước liền kề) khi không còn năm nào khác có
    // dữ liệu. Luôn trả về [năm nhỏ, năm lớn] (sắp theo thời gian) để cột
    // trong báo cáo luôn đi từ trái sang phải theo đúng thứ tự thời gian, bất
    // kể người dùng chọn năm nào làm "năm chính".
    // Trả về [primaryYear, otherYear] theo ĐÚNG thứ tự này (năm chính LUÔN
    // đứng trước) — KHÔNG sắp xếp tăng dần như trước nữa. Lý do: năm so sánh
    // nay có thể TRÙNG năm chính (so sánh 2 Loại báo cáo cùng 1 năm, xem
    // renderBudget2OverviewYearChips()) — nếu sort theo giá trị, khi 2 năm
    // bằng nhau sẽ không còn cách nào phân biệt đâu là "vế chính"/"vế so
    // sánh" để gắn đúng Loại báo cáo (budget2TemplateYearStagePairs() bên
    // dưới dựa vào ĐÚNG VỊ TRÍ trong mảng này, không dựa vào so sánh giá trị).
    function budget2TemplateReportYears() {
      if (budget2CompareYears.length) {
        return [budget2PrimaryYear, budget2CompareYears[0]];
      }
      const otherDataYears = (budget2AllYearsPresent() || []).filter(y => y !== budget2PrimaryYear);
      const other = otherDataYears.length
        ? otherDataYears.reduce((best, y) => Math.abs(y - budget2PrimaryYear) < Math.abs(best - budget2PrimaryYear) ? y : best)
        : budget2PrimaryYear - 1;
      return [budget2PrimaryYear, other];
    }
    // (Đổi tên cột theo đúng Loại báo cáo đã chọn) yearA = năm chính (luôn
    // mang budget2PrimaryStage), yearB = năm so sánh (luôn mang
    // budget2CompareStage) — theo ĐÚNG vị trí trả về từ
    // budget2TemplateReportYears(), không suy luận qua so sánh giá trị năm
    // (sai khi 2 năm bằng nhau — xem chú thích ở hàm đó).
    function budget2TemplateYearStagePairs() {
      const [yearA, yearB] = budget2TemplateReportYears();
      return { yearA, stageA: budget2PrimaryStage, yearB, stageB: budget2CompareStage };
    }
    // yearA/yearB nay có thể bằng nhau (so sánh 2 Loại báo cáo cùng 1 năm) —
    // "2027-2027" trong tiêu đề/tên file sẽ gây hiểu lầm là 2 năm khác nhau.
    function budget2TplYearRangeLabel(yearA, yearB) {
      return yearA === yearB ? String(yearA) : `${yearA}-${yearB}`;
    }
    // (Tự nhận diện Phần mềm liên kết cho dòng CHƯA từng gán tay) Phần lớn dữ
    // liệu Ngân sách CŨ (nhập trước khi có ô "Phần mềm liên kết") không có
    // software_id — trước đây báo cáo luôn hiện "—" cho mọi dòng này dù Nội
    // dung TRÙNG Y HỆT tên 1 phần mềm đã có sẵn trong danh mục Bản quyền (VD
    // "Adobe Photoshop", "Axure RP") — người dùng phản ánh đúng: hệ thống
    // phải tự ghép được những trường hợp rõ ràng này, không bắt gán tay lại
    // toàn bộ dữ liệu cũ. Chỉ nhận diện khi CHẮC CHẮN (khớp nguyên văn, hoặc
    // Nội dung/tên phần mềm là TIỀN TỐ trọn vẹn của nhau — có ranh giới từ rõ
    // ràng, không khớp giữa chừng 1 từ) — KHÔNG đoán mò qua từ khóa chung
    // chung, tránh gán nhầm sang phần mềm khác rồi hiện sai Loại license.
    // Trường hợp mơ hồ (VD "AutoCAD QHTK 3" vs danh mục "Autodesk AutoCAD" —
    // thiếu hẳn chữ "Autodesk") vẫn hiện "—", người dùng tự gán tay qua ô
    // "Phần mềm liên kết" nếu muốn.
    function budget2NormalizeForMatch(s) {
      return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
    }
    function budget2GuessSoftwareId(content) {
      const norm = budget2NormalizeForMatch(content);
      if (!norm) return null;
      let best = null, bestLen = 0;
      (budget2DB.software || []).forEach(s => {
        const sName = budget2NormalizeForMatch(s.name);
        if (sName.length < 3) return;
        const matches = norm === sName
          || norm.startsWith(sName + ' ')
          || sName.startsWith(norm + ' ');
        if (matches && sName.length > bestLen) { best = s; bestLen = sName.length; }
      });
      return best ? best.id : null;
    }
    // explicitOnly=true (mặc định) chỉ trả Loại license khi dòng ĐÃ gán tay
    // software_id — dùng cho UI/form, nơi cần phân biệt rõ "chưa gán" (—) với
    // "đã gán nhưng không rõ loại". Khi softwareId KHÔNG được truyền thẳng,
    // hàm gọi ở báo cáo tự thử budget2GuessSoftwareId(content) trước, có kèm
    // dấu * đánh dấu "tự nhận diện" để không lẫn với dòng đã xác nhận tay.
    function budget2SoftwareLicenseLabel(softwareId, content) {
      let guessed = false;
      if (!softwareId && content) {
        softwareId = budget2GuessSoftwareId(content);
        guessed = !!softwareId;
      }
      if (!softwareId) return '—';
      const s = budget2DB.software.find(x => x.id === Number(softwareId));
      if (!s) return '—';
      const label = s.licenseType === 'PERPETUAL' ? 'Vĩnh viễn' : 'Theo năm';
      return guessed ? `${label} *` : label;
    }
    // Dòng NGUỒN theo đúng 1 giai đoạn + 1 năm — dùng chung cho cả 3 sheet,
    // tránh mỗi sheet tự lọc lại 1 kiểu rồi lệch số với nhau.
    function budget2TemplateRawLines(stage, year) {
      if (stage === 'USED') {
        return budget2DB.lines.filter(l => l.stage === 'USED' && l.parentId != null && l.status !== 'DRAFT' && l.budgetYear === year);
      }
      return budget2DB.lines.filter(l => l.stage === stage && l.status !== 'DRAFT' && l.budgetYear === year);
    }
    // Gộp các dòng Đề xuất/Sử dụng "CÙNG 1 HẠNG MỤC" (cùng Danh mục + cùng
    // Nội dung, so khớp không phân biệt hoa/thường/khoảng trắng thừa — Nội
    // dung của dòng Sử dụng LUÔN kế thừa nguyên văn từ dòng Phê duyệt gốc nên
    // khớp tự nhiên nếu không ai sửa tay giữa chừng) thành 1 dòng báo cáo,
    // mang theo đủ Số lượng/Thành tiền Ngân sách VÀ Thực hiện của CẢ 2 năm —
    // giống đúng cách file mẫu trình bày (1 phần mềm = 1 dòng, nhiều cột năm).
    // (Đổi tên cột theo đúng Loại báo cáo đã chọn) Mỗi năm (A/B) nay chỉ mang
    // ĐÚNG 1 giá trị theo ĐÚNG 1 Loại báo cáo đã chọn cho năm đó (stageA/
    // stageB — budget2TemplateYearStagePairs()), KHÔNG còn cố định "Ngân sách
    // = Đề xuất + Thực hiện = Sử dụng" cho cả 2 năm như trước.
    function budget2TemplateBuildCategoryRows(yearA, stageA, yearB, stageB) {
      const setA = budget2TemplateRawLines(BUDGET2_STAGE_DB[stageA], yearA);
      const setB = budget2TemplateRawLines(BUDGET2_STAGE_DB[stageB], yearB);
      const keyOf = l => `${l.itemCategory || ''}||${String(l.content || '').trim().toLowerCase()}`;
      const rowsMap = new Map();
      function ensureRow(l) {
        const key = keyOf(l);
        if (!rowsMap.has(key)) {
          rowsMap.set(key, {
            category: l.itemCategory || '',
            label: l.content,
            softwareId: l.softwareId || null,
            a: { qty: 0, total: 0 },
            b: { qty: 0, total: 0 }
          });
        }
        const row = rowsMap.get(key);
        if (!row.softwareId && l.softwareId) row.softwareId = l.softwareId;
        return row;
      }
      setA.forEach(l => { const r = ensureRow(l); r.a.qty += l.quantity; r.a.total += l.totalAmount; });
      setB.forEach(l => { const r = ensureRow(l); r.b.qty += l.quantity; r.b.total += l.totalAmount; });
      return [...rowsMap.values()];
    }
    // --- Tiện ích dựng sheet ExcelJS thủ công (tiêu đề lớn + bảng có viền) —
    // dùng chung cho cả 3 sheet của báo cáo kiểu mẫu CNTT bên dưới. ---
    function budget2TplAddTitle(ws, text, colSpan) {
      ws.mergeCells(1, 1, 1, colSpan);
      const cell = ws.getCell(1, 1);
      cell.value = text;
      cell.font = { bold: true, size: 13 };
      ws.addRow([]);
    }
    function budget2TplAddHeaderRow(ws, labels) {
      const row = ws.addRow(labels.map(sanitizeXlsxCellValue));
      row.font = { bold: true };
      row.eachCell(c => { c.border = { bottom: { style: 'thin' } }; c.alignment = { wrapText: true, vertical: 'middle' }; });
      return row;
    }
    function budget2TplAddSectionRow(ws, text, colSpan) {
      const rowNum = ws.rowCount + 1;
      ws.mergeCells(rowNum, 1, rowNum, colSpan);
      const row = ws.getRow(rowNum);
      row.getCell(1).value = text;
      row.font = { bold: true };
      row.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF6FF' } };
    }
    function budget2TplAutoWidth(ws) {
      ws.columns.forEach(col => {
        let maxLen = 10;
        col.eachCell({ includeEmpty: true }, cell => { maxLen = Math.max(maxLen, String(cell.value ?? '').length); });
        col.width = Math.min(maxLen + 2, 50);
      });
    }

    // --- Sheet 1: Chi tiết theo hạng mục (~ sheet "Danh mục đầu tư" file mẫu) ---
    function budget2TplBuildDetailSheet(wb, yearA, stageA, yearB, stageB) {
      const ws = wb.addWorksheet('Chi tiết theo hạng mục'.slice(0, 31));
      const COLS = 8; // Stt, Nội dung, Danh mục, Loại license, SL A, {Loại A} A, {Loại B} B, Ghi chú
      const labelA = `${BUDGET2_STAGE_VN[stageA]} ${yearA}`;
      const labelB = `${BUDGET2_STAGE_VN[stageB]} ${yearB}`;
      budget2TplAddTitle(ws, `DỰ TRÙ CHI PHÍ CÔNG NGHỆ THÔNG TIN — CHI TIẾT THEO HẠNG MỤC (${budget2TplYearRangeLabel(yearA, yearB)})`, COLS);
      budget2TplAddHeaderRow(ws, ['Stt', 'Nội dung', 'Danh mục', 'Loại license', `SL ${yearA}`, labelA, labelB, 'Ghi chú']);
      const allRows = budget2TemplateBuildCategoryRows(yearA, stageA, yearB, stageB);
      const grandTotal = { a: 0, b: 0 };
      budget2DB.categories.forEach(cat => {
        const rowsOfCat = allRows.filter(r => r.category === cat.code).sort((x, y) => (y.a.total + y.b.total) - (x.a.total + x.b.total));
        if (!rowsOfCat.length) return;
        budget2TplAddSectionRow(ws, cat.name, COLS);
        let stt = 1;
        let catTotal = { a: 0, b: 0 };
        rowsOfCat.forEach(r => {
          ws.addRow([stt++, r.label, cat.name, budget2SoftwareLicenseLabel(r.softwareId, r.label),
            r.a.qty || r.b.qty || '', r.a.total, r.b.total, ''
          ].map(sanitizeXlsxCellValue));
          catTotal.a += r.a.total; catTotal.b += r.b.total;
        });
        const totalRow = ws.addRow(['', `Chi phí dự tính — ${cat.name}`, '', '', '', catTotal.a, catTotal.b, '']);
        totalRow.font = { bold: true };
        grandTotal.a += catTotal.a; grandTotal.b += catTotal.b;
      });
      budget2TplAddSectionRow(ws, 'Tổng chi phí dự kiến', COLS);
      const grandRow = ws.addRow(['', 'Tổng cộng', '', '', '', grandTotal.a, grandTotal.b, '']);
      grandRow.font = { bold: true };
      ws.addRow([]);
      const noteRow = ws.addRow(['', '* Loại license hệ thống TỰ NHẬN DIỆN theo tên trùng/gần đúng với danh mục Bản quyền (dòng chưa gán tay "Phần mềm liên kết") — không có dấu * là đã được gán tay, xác nhận chắc chắn.', '', '', '', '', '', '']);
      noteRow.font = { italic: true, size: 9, color: { argb: 'FF6B7280' } };
      ws.getColumn(2).width = 40;
      [6, 7].forEach(c => { ws.getColumn(c).numFmt = '#,##0'; });
      budget2TplAutoWidth(ws);
      return ws;
    }

    // --- Sheet 2: Chi phí theo đơn vị (~ sheet "Chi phí đầu tư theo đơn vị") —
    // 1 năm (năm chính budget2PrimaryYear), nguồn Ngân sách đề xuất (PROPOSED),
    // ma trận Công ty/Đơn vị x Danh mục (dynamic, đúng danh mục hệ thống) +
    // Capex/Opex/Tổng tiền. ---
    function budget2TplBuildByUnitSheet(wb, year, stage) {
      const ws = wb.addWorksheet('Chi phí theo đơn vị'.slice(0, 31));
      const catCols = budget2DB.categories.length;
      const COLS = 2 + catCols + 3; // Công ty, Đơn vị, [danh mục...], Capex, Opex, Tổng tiền
      budget2TplAddTitle(ws, `DỰ TRÙ CHI PHÍ CÔNG NGHỆ THÔNG TIN THEO ĐƠN VỊ — NĂM ${year} (${BUDGET2_STAGE_VN[stage]})`, COLS);
      budget2TplAddHeaderRow(ws, ['Công ty', 'Đơn vị', ...budget2DB.categories.map(c => c.name), 'Capex', 'Opex', 'Tổng tiền']);
      const lines = budget2TemplateRawLines(BUDGET2_STAGE_DB[stage], year);
      const unitMap = new Map(); // "companyId|orgUnitId" -> { companyId, orgUnitId, byCat: {code: total}, capex, opex }
      lines.forEach(l => {
        const key = `${l.companyId || 0}|${l.orgUnitId || 0}`;
        if (!unitMap.has(key)) {
          unitMap.set(key, { companyId: l.companyId, orgUnitId: l.orgUnitId, byCat: {}, capex: 0, opex: 0 });
        }
        const u = unitMap.get(key);
        u.byCat[l.itemCategory] = (u.byCat[l.itemCategory] || 0) + l.totalAmount;
        if (l.budgetType === 'CAPEX') u.capex += l.totalAmount; else u.opex += l.totalAmount;
      });
      const grand = { byCat: {}, capex: 0, opex: 0 };
      [...unitMap.values()]
        .sort((a, b) => (budget2CompanyName(a.companyId) || '').localeCompare(budget2CompanyName(b.companyId) || '') || (budget2OrgUnitName(a.orgUnitId) || '').localeCompare(budget2OrgUnitName(b.orgUnitId) || ''))
        .forEach(u => {
          const catVals = budget2DB.categories.map(c => u.byCat[c.code] || 0);
          catVals.forEach((v, i) => { const code = budget2DB.categories[i].code; grand.byCat[code] = (grand.byCat[code] || 0) + v; });
          grand.capex += u.capex; grand.opex += u.opex;
          ws.addRow([
            u.companyId ? budget2CompanyName(u.companyId) : '(Chưa gán công ty)',
            u.orgUnitId ? budget2OrgUnitName(u.orgUnitId) : '—',
            ...catVals, u.capex, u.opex, u.capex + u.opex
          ].map(sanitizeXlsxCellValue));
        });
      const totalRow = ws.addRow(['Tổng cộng', '', ...budget2DB.categories.map(c => grand.byCat[c.code] || 0), grand.capex, grand.opex, grand.capex + grand.opex]);
      totalRow.font = { bold: true };
      ws.getColumn(1).width = 24; ws.getColumn(2).width = 30;
      for (let c = 3; c <= COLS; c++) ws.getColumn(c).numFmt = '#,##0';
      budget2TplAutoWidth(ws);
      return ws;
    }

    // --- Sheet mới: Chi tiết theo Đơn vị (~ bản "soi sâu hơn" của sheet "Chi
    // phí theo đơn vị" ở trên — thay vì gộp mỗi Đơn vị thành 1 dòng theo
    // Danh mục, liệt kê TỪNG dòng ngân sách (Danh mục + Nội dung cụ thể +
    // Số lượng + Thành tiền) trong từng Công ty/Đơn vị, kèm 1 dòng "Tổng cộng"
    // ngay dưới mỗi Đơn vị — phục vụ nhu cầu lọc/pivot chi tiết hơn ngay trên
    // Excel theo yêu cầu người dùng. Cùng nguồn dữ liệu + cùng Năm/Loại báo
    // cáo với sheet "Chi phí theo đơn vị" nên luôn khớp số với nhau.
    function budget2TplBuildByUnitDetailSheet(wb, year, stage) {
      const ws = wb.addWorksheet('Chi tiết theo Đơn vị'.slice(0, 31));
      const COLS = 7; // Công ty, Đơn vị, Danh mục, Nội dung, Loại, Số lượng, Thành tiền
      budget2TplAddTitle(ws, `TỔNG HỢP CHI PHÍ CHI TIẾT THEO ĐƠN VỊ — NĂM ${year} (${BUDGET2_STAGE_VN[stage]})`, COLS);
      budget2TplAddHeaderRow(ws, ['Công ty', 'Đơn vị', 'Danh mục', 'Nội dung', 'Loại', 'Số lượng', 'Thành tiền']);
      const lines = budget2TemplateRawLines(BUDGET2_STAGE_DB[stage], year);
      const unitMap = new Map(); // "companyId|orgUnitId" -> { companyId, orgUnitId, lines: [] }
      lines.forEach(l => {
        const key = `${l.companyId || 0}|${l.orgUnitId || 0}`;
        if (!unitMap.has(key)) unitMap.set(key, { companyId: l.companyId, orgUnitId: l.orgUnitId, lines: [] });
        unitMap.get(key).lines.push(l);
      });
      const catOrder = new Map(budget2DB.categories.map((c, i) => [c.code, i]));
      let grandQty = 0, grandTotal = 0;
      [...unitMap.values()]
        .sort((a, b) => (budget2CompanyName(a.companyId) || '').localeCompare(budget2CompanyName(b.companyId) || '') || (budget2OrgUnitName(a.orgUnitId) || '').localeCompare(budget2OrgUnitName(b.orgUnitId) || ''))
        .forEach(u => {
          const companyName = u.companyId ? budget2CompanyName(u.companyId) : '(Chưa gán công ty)';
          const unitName = u.orgUnitId ? budget2OrgUnitName(u.orgUnitId) : '—';
          const sortedLines = u.lines.slice().sort((x, y) =>
            (catOrder.get(x.itemCategory) ?? 99) - (catOrder.get(y.itemCategory) ?? 99) || y.totalAmount - x.totalAmount);
          let unitQty = 0, unitTotal = 0;
          sortedLines.forEach(l => {
            ws.addRow([companyName, unitName, budget2CategoryLabel(l.itemCategory) || '—', l.content, l.budgetType, l.quantity, l.totalAmount].map(sanitizeXlsxCellValue));
            unitQty += l.quantity; unitTotal += l.totalAmount;
          });
          const subtotalRow = ws.addRow([companyName, unitName, '', `Tổng cộng — ${unitName}`, '', unitQty, unitTotal].map(sanitizeXlsxCellValue));
          subtotalRow.font = { bold: true };
          subtotalRow.eachCell(c => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF6FF' } }; });
          grandQty += unitQty; grandTotal += unitTotal;
        });
      const grandRow = ws.addRow(['', '', '', 'TỔNG CỘNG TOÀN BỘ', '', grandQty, grandTotal]);
      grandRow.font = { bold: true };
      ws.getColumn(1).width = 24; ws.getColumn(2).width = 28; ws.getColumn(4).width = 34;
      ws.getColumn(6).numFmt = '#,##0'; ws.getColumn(7).numFmt = '#,##0';
      budget2TplAutoWidth(ws);
      return ws;
    }

    // --- Sheet 3: Tổng hợp (~ sheet "Tổng hợp") — theo Danh mục, theo Loại
    // chi phí (OPEX/CAPEX), theo Tháng, 2 năm đối chiếu Ngân sách/Thực hiện. ---
    function budget2TplBuildSummarySheet(wb, yearA, stageA, yearB, stageB) {
      const ws = wb.addWorksheet('Tổng hợp'.slice(0, 31));
      const COLS = 4;
      const labelA = `${BUDGET2_STAGE_VN[stageA]} ${yearA}`;
      const labelB = `${BUDGET2_STAGE_VN[stageB]} ${yearB}`;
      budget2TplAddTitle(ws, `DỰ TOÁN TỔNG CHI PHÍ HẠ TẦNG CNTT — ${budget2TplYearRangeLabel(yearA, yearB)}`, COLS);

      // I. Theo Danh mục
      budget2TplAddSectionRow(ws, 'I. Theo Danh mục', COLS);
      budget2TplAddHeaderRow(ws, ['Danh mục', labelA, labelB]);
      const catRows = budget2TemplateBuildCategoryRows(yearA, stageA, yearB, stageB);
      const byCat = new Map(budget2DB.categories.map(c => [c.code, { a: 0, b: 0 }]));
      catRows.forEach(r => {
        if (!byCat.has(r.category)) return;
        const agg = byCat.get(r.category);
        agg.a += r.a.total; agg.b += r.b.total;
      });
      const catTotal = { a: 0, b: 0 };
      budget2DB.categories.forEach(c => {
        const v = byCat.get(c.code);
        ws.addRow([c.name, v.a, v.b].map(sanitizeXlsxCellValue));
        catTotal.a += v.a; catTotal.b += v.b;
      });
      const catTotalRow = ws.addRow(['Tổng chi phí', catTotal.a, catTotal.b]);
      catTotalRow.font = { bold: true };
      ws.addRow([]);

      // Tỷ trọng (%) theo Danh mục
      budget2TplAddSectionRow(ws, 'Tỷ trọng đầu tư theo Danh mục (%)', COLS);
      budget2TplAddHeaderRow(ws, ['Danh mục', `% ${labelA}`, `% ${labelB}`]);
      const pct = (v, total) => total > 0 ? Math.round(v / total * 1000) / 10 : 0;
      budget2DB.categories.forEach(c => {
        const v = byCat.get(c.code);
        ws.addRow([c.name, pct(v.a, catTotal.a), pct(v.b, catTotal.b)]);
      });
      ws.addRow([]);

      // II. Theo Loại chi phí (OPEX/CAPEX)
      budget2TplAddSectionRow(ws, 'II. Theo Loại chi phí (OPEX/CAPEX)', COLS);
      budget2TplAddHeaderRow(ws, ['Loại chi phí', labelA, labelB]);
      function sumByType(stage, year, type) {
        return budget2TemplateRawLines(stage, year).filter(l => l.budgetType === type).reduce((s, l) => s + l.totalAmount, 0);
      }
      const typeRows = ['OPEX', 'CAPEX'].map(t => ({
        label: t,
        a: sumByType(BUDGET2_STAGE_DB[stageA], yearA, t),
        b: sumByType(BUDGET2_STAGE_DB[stageB], yearB, t)
      }));
      typeRows.forEach(r => ws.addRow([r.label, r.a, r.b]));
      const typeTotal = typeRows.reduce((s, r) => ({ a: s.a + r.a, b: s.b + r.b }), { a: 0, b: 0 });
      const typeTotalRow = ws.addRow(['Tổng cộng', typeTotal.a, typeTotal.b]);
      typeTotalRow.font = { bold: true };
      ws.addRow([]);
      budget2TplAddSectionRow(ws, 'Tỷ trọng đầu tư theo Loại chi phí (%)', COLS);
      budget2TplAddHeaderRow(ws, ['Loại chi phí', `% ${labelA}`, `% ${labelB}`]);
      typeRows.forEach(r => ws.addRow([r.label, pct(r.a, typeTotal.a), pct(r.b, typeTotal.b)]));
      ws.addRow([]);

      // III. Phân bổ theo Tháng (năm chính yearA, đúng Loại báo cáo đã chọn
      // cho yearA — KHÔNG còn cố định "Ngân sách đề xuất" như trước).
      budget2TplAddSectionRow(ws, `III. Phân bổ đầu tư theo Tháng — năm ${yearA} (${BUDGET2_STAGE_VN[stageA]})`, COLS);
      budget2TplAddHeaderRow(ws, ['Tháng', 'OPEX', 'CAPEX', 'Tổng']);
      const monthBudget = budget2MonthOpexCapex(yearA, BUDGET2_STAGE_METRIC[stageA]);
      let monthTotal = { opex: 0, capex: 0 };
      monthBudget.forEach((m, i) => {
        ws.addRow([`Tháng ${i + 1}`, m.opex, m.capex, m.opex + m.capex]);
        monthTotal.opex += m.opex; monthTotal.capex += m.capex;
      });
      const monthTotalRow = ws.addRow(['Tổng cộng', monthTotal.opex, monthTotal.capex, monthTotal.opex + monthTotal.capex]);
      monthTotalRow.font = { bold: true };

      ws.getColumn(1).width = 28;
      for (let c = 2; c <= 4; c++) ws.getColumn(c).numFmt = '#,##0';
      budget2TplAutoWidth(ws);
      return ws;
    }

    // Dòng NGUỒN cho sheet 4 — gộp theo "hạng mục" (Danh mục + Nội dung, cùng
    // khóa với budget2TemplateBuildCategoryRows) nhưng trải trên 3 mốc năm
    // KHÁC NHAU: NĂM actual (Thực hiện/USED — năm đã khép sổ), ƯTH năm estimate
    // (Phê duyệt/APPROVED — năm chưa khép sổ, dùng số đã duyệt làm số ước tính),
    // Kế hoạch chi tiết năm plan (Đề xuất/PROPOSED — năm đang lập ngân sách,
    // tách theo budget_month để ra 12 cột tháng).
    function budget2TplBuildMonthlyDetailRows(yearActual, yearEstimate, yearPlan) {
      const actualLines = budget2TemplateRawLines('USED', yearActual);
      const estimateLines = budget2DB.lines.filter(l => l.stage === 'APPROVED' && l.status !== 'DRAFT' && l.budgetYear === yearEstimate);
      const planLines = budget2TemplateRawLines('PROPOSED', yearPlan);
      const keyOf = l => `${l.itemCategory || ''}||${String(l.content || '').trim().toLowerCase()}`;
      const rowsMap = new Map();
      function ensureRow(l) {
        const key = keyOf(l);
        if (!rowsMap.has(key)) {
          rowsMap.set(key, {
            category: l.itemCategory || '', label: l.content, description: l.description || '',
            companyId: l.companyId || null,
            actual: 0, estimate: 0, planTotal: 0, planQuantity: 0, planPreVatValue: 0, planVatValue: 0,
            planUnitPrice: undefined, planVatPercent: undefined, planMonths: Array(12).fill(0)
          });
        }
        return rowsMap.get(key);
      }
      actualLines.forEach(l => { const r = ensureRow(l); r.actual += l.totalAmount; });
      estimateLines.forEach(l => {
        const r = ensureRow(l);
        r.estimate += l.totalAmount;
        if (!r.companyId && l.companyId) r.companyId = l.companyId;
      });
      // "unitPrice" của Ngân sách vốn LÀ giá trước VAT (xem computeBudget2Total ở
      // server.js: totalAmount = SL × unitPrice × (1+VAT%)). Mọi giá trị đều tính
      // XUÔI từ SL/Đơn giá/VAT% gốc của từng dòng (KHÔNG bao giờ suy ngược từ
      // totalAmount/"thành tiền"): Giá trị = SL×Đơn giá, Giá trị VAT = Giá trị×VAT%
      // — cộng 2 cái này lại mới ra "Giá trị sau VAT" (dựng ở sheet, không phải
      // chia hay trừ ngược từ Tổng cộng). Đơn giá/VAT% hiển thị GIỮ NGUYÊN giá trị
      // thật đã nhập (không chia tổng ra để tính bình quân) — nếu các dòng gộp
      // chung 1 ô (nhiều tháng) có giá/VAT khác nhau thật sự, để trống thay vì bịa
      // ra 1 con số bình quân không có thật.
      planLines.forEach(l => {
        const r = ensureRow(l);
        if (!r.companyId && l.companyId) r.companyId = l.companyId;
        if (!r.description && l.description) r.description = l.description;
        const m = Number(l.budgetMonth) || 0;
        if (m >= 1 && m <= 12) r.planMonths[m - 1] += l.totalAmount;
        r.planTotal += l.totalAmount;
        const qty = Number(l.quantity) || 0;
        const price = Number(l.unitPrice) || 0;
        const vatPct = Number(l.vatPercent) || 0;
        const lineValue = qty * price;
        r.planQuantity += qty;
        r.planPreVatValue += lineValue;
        r.planVatValue += lineValue * vatPct / 100;
        if (qty > 0) {
          if (r.planUnitPrice === undefined) { r.planUnitPrice = price; r.planVatPercent = vatPct; }
          else {
            if (r.planUnitPrice !== null && Math.abs(r.planUnitPrice - price) > 0.01) r.planUnitPrice = null;
            if (r.planVatPercent !== null && Math.abs(r.planVatPercent - vatPct) > 0.001) r.planVatPercent = null;
          }
        }
      });
      return [...rowsMap.values()];
    }

    // --- Sheet 4: Chi tiết hạng mục CNTT (~ sheet "Chi tiết hạng mục CNTT" file
    // mẫu) — Năm actual (Thực hiện) + Ước TH năm estimate (Phê duyệt) + Kế
    // hoạch chi tiết theo Tháng năm plan (Đề xuất), cùng Chênh lệch so với
    // Ước TH, nhóm theo Danh mục (I, II, III...). ---
    // Tô vàng 6 cột tách VAT (Số lượng/Đơn giá/Giá trị/VAT (%)/Giá trị VAT/Giá
    // trị sau VAT) trong sheet Chi tiết hạng mục CNTT — theo đúng mẫu Excel kế
    // hoạch CNTT nội bộ đang dùng, để khỏi phải tự dò VLOOKUP tay (hay bị lỗi
    // #N/A) nữa. "Giá trị sau VAT" = Giá trị + Giá trị VAT, dựng XUÔI ngay tại
    // đây — không phải lấy lại cột "Tổng cộng" rồi chia/trừ ngược ra VAT.
    const BUDGET2_CNTT_PREVAT_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFF00' } };
    function budget2TplBuildMonthlyDetailSheet(wb, yearActual, yearEstimate, yearPlan) {
      const ws = wb.addWorksheet('Chi tiết hạng mục CNTT'.slice(0, 31));
      const COLS = 28;
      budget2TplAddTitle(ws, `CHI TIẾT HẠNG MỤC CÔNG NGHỆ THÔNG TIN — KẾ HOẠCH NĂM ${yearPlan}`, COLS);

      // Tiêu đề 2 tầng: tầng trên gộp theo nhóm cột (Kế hoạch chi tiết / Chênh
      // lệch), tầng dưới ghi rõ Tổng cộng/Số lượng/Đơn giá/Giá trị/VAT (%)/Giá
      // trị VAT/Giá trị sau VAT/T1..T12/Giá trị/Tỷ lệ — các cột còn lại
      // (Stt..Ghi chú) gộp dọc xuyên cả 2 tầng vì chỉ có 1 tiêu đề.
      const topLabels = ['Stt', 'Hạng mục ngân sách chi phí/ Sự kiện', 'Mô tả chi tiết',
        'Đơn vị thụ hưởng ngân sách (Tập đoàn/CTTV)', `NĂM ${yearActual}`, `ƯTH NĂM ${yearEstimate}`,
        `KẾ HOẠCH CHI TIẾT NĂM ${yearPlan}`, ...Array(18).fill(''),
        `Chênh lệch so với Ước TH ${yearEstimate}`, '', 'Ghi chú'];
      const topRow = ws.addRow(topLabels.map(sanitizeXlsxCellValue));
      const subLabels = ['', '', '', '', '', '', 'Tổng cộng', 'Số lượng', 'Đơn giá', 'Giá trị', 'VAT (%)', 'Giá trị VAT', 'Giá trị sau VAT',
        ...Array.from({ length: 12 }, (_, i) => `T${i + 1}`), 'Giá trị', 'Tỷ lệ', ''];
      const subRow = ws.addRow(subLabels.map(sanitizeXlsxCellValue));
      ws.mergeCells(topRow.number, 7, topRow.number, 25);
      ws.mergeCells(topRow.number, 26, topRow.number, 27);
      [1, 2, 3, 4, 5, 6, 28].forEach(c => ws.mergeCells(topRow.number, c, subRow.number, c));
      [topRow, subRow].forEach(r => {
        r.font = { bold: true };
        r.eachCell({ includeEmpty: true }, c => { c.border = { bottom: { style: 'thin' } }; c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }; });
      });
      [8, 9, 10, 11, 12, 13].forEach(c => { subRow.getCell(c).fill = BUDGET2_CNTT_PREVAT_FILL; });

      const rows = budget2TplBuildMonthlyDetailRows(yearActual, yearEstimate, yearPlan);
      const pctOf = (diff, base) => base > 0 ? Math.round(diff / base * 1000) / 10 : '';
      // Đơn giá/VAT% hiển thị ĐÚNG giá trị thật đã nhập (planUnitPrice/
      // planVatPercent) — null nghĩa là các dòng gộp chung ô này có giá/VAT
      // KHÁC NHAU thật sự, để trống thay vì bịa 1 con số bình quân.
      const unitPriceOf = r => (r.planUnitPrice === undefined || r.planUnitPrice === null) ? '' : r.planUnitPrice;
      const vatPercentOf = r => (r.planVatPercent === undefined || r.planVatPercent === null) ? '' : r.planVatPercent;

      const grand = { actual: 0, estimate: 0, planTotal: 0, planQuantity: 0, planPreVatValue: 0, planVatValue: 0, planMonths: Array(12).fill(0) };
      rows.forEach(r => {
        grand.actual += r.actual; grand.estimate += r.estimate; grand.planTotal += r.planTotal;
        grand.planQuantity += r.planQuantity; grand.planPreVatValue += r.planPreVatValue; grand.planVatValue += r.planVatValue;
        r.planMonths.forEach((v, i) => { grand.planMonths[i] += v; });
      });
      const grandDiff = grand.planTotal - grand.estimate;
      // TỔNG CỘNG gộp từ RẤT nhiều mặt hàng khác nhau — không có 1 Đơn giá/VAT%
      // chung nào đúng cả, nên để trống 2 cột đó (không bịa số bình quân); Giá
      // trị/Giá trị VAT/Giá trị sau VAT vẫn cộng dồn được vì là phép cộng đơn
      // thuần (không suy ngược).
      const grandRow = ws.addRow(['', 'TỔNG CỘNG', '', '', grand.actual, grand.estimate, grand.planTotal,
        grand.planQuantity, '', grand.planPreVatValue, '', grand.planVatValue, grand.planPreVatValue + grand.planVatValue,
        ...grand.planMonths, grandDiff, pctOf(grandDiff, grand.estimate), ''
      ].map(sanitizeXlsxCellValue));
      grandRow.font = { bold: true };
      [8, 9, 10, 11, 12, 13].forEach(c => { grandRow.getCell(c).fill = BUDGET2_CNTT_PREVAT_FILL; });

      const ROMAN = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];
      let groupIdx = 0;
      budget2DB.categories.forEach(cat => {
        const rowsOfCat = rows.filter(r => r.category === cat.code);
        if (!rowsOfCat.length) return;
        budget2TplAddSectionRow(ws, `${ROMAN[groupIdx] || (groupIdx + 1)}. ${cat.name}`, COLS);
        groupIdx++;
        let stt = 1;
        rowsOfCat.forEach(r => {
          const diff = r.planTotal - r.estimate;
          const dataRow = ws.addRow([stt++, r.label, r.description || '',
            r.companyId ? budget2CompanyName(r.companyId) : '—',
            r.actual, r.estimate, r.planTotal, r.planQuantity, unitPriceOf(r), r.planPreVatValue,
            vatPercentOf(r), r.planVatValue, r.planPreVatValue + r.planVatValue,
            ...r.planMonths, diff, pctOf(diff, r.estimate), ''
          ].map(sanitizeXlsxCellValue));
          [8, 9, 10, 11, 12, 13].forEach(c => { dataRow.getCell(c).fill = BUDGET2_CNTT_PREVAT_FILL; });
        });
      });

      ws.getColumn(2).width = 34; ws.getColumn(3).width = 28; ws.getColumn(4).width = 24;
      for (let c = 5; c <= 26; c++) {
        if (c === 8) ws.getColumn(c).numFmt = '#,##0.##';
        else if (c === 11) ws.getColumn(c).numFmt = '0.0"%"';
        else ws.getColumn(c).numFmt = '#,##0';
      }
      ws.getColumn(27).numFmt = '0.0"%"';
      budget2TplAutoWidth(ws);
      return ws;
    }

    async function exportBudget2TemplateStyleXlsx() {
      if (!budget2DB.loaded || !budget2DB.lines.length) return showToast('Chưa có dữ liệu Ngân sách để xuất.', 'warning');
      const { yearA, stageA, yearB, stageB } = budget2TemplateYearStagePairs();
      const wb = new ExcelJS.Workbook();
      budget2TplBuildDetailSheet(wb, yearA, stageA, yearB, stageB);
      budget2TplBuildByUnitSheet(wb, budget2PrimaryYear, budget2PrimaryStage);
      budget2TplBuildByUnitDetailSheet(wb, budget2PrimaryYear, budget2PrimaryStage);
      budget2TplBuildSummarySheet(wb, yearA, stageA, yearB, stageB);
      budget2TplBuildMonthlyDetailSheet(wb, budget2PrimaryYear - 2, budget2PrimaryYear - 1, budget2PrimaryYear);
      const buf = await wb.xlsx.writeBuffer();
      const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = `du_tru_chi_phi_cntt_${budget2TplYearRangeLabel(yearA, yearB)}.xlsx`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      showToast('Đã xuất báo cáo.', 'success');
    }
    // Danh sách năm hiển thị trong bộ lọc "Theo kỳ" — lấy từ toàn bộ dữ liệu
    // đang có (không phụ thuộc dimension đang chọn) để không bỏ sót năm nào.
    function budget2AllYearsPresent() {
      const years = new Set();
      (budget2ReportsData.total || []).forEach(r => { if (r.budgetYear) years.add(r.budgetYear); });
      return [...years].sort((a, b) => a - b);
    }
    function populateBudget2ReportYearSelect() {
      const sel = document.getElementById('budget2ReportYear');
      if (!sel || !budget2ReportsData) return;
      const years = budget2AllYearsPresent();
      const current = sel.value;
      sel.innerHTML = '<option value="">-- Tất cả năm (gộp) --</option>' + years.map(y => `<option value="${y}">${y}</option>`).join('');
      if (years.includes(Number(current))) sel.value = current;
    }
    function onBudget2ReportModeChange(mode) {
      budget2ReportFilters.mode = mode;
      budget2ReportTablePage = 1;
      document.getElementById('budget2ReportModeSingle').classList.toggle('hidden', mode !== 'single');
      document.getElementById('budget2ReportModeCompare').classList.toggle('hidden', mode !== 'compare');
      document.getElementById('btnBudget2ReportModeSingle').classList.toggle('active', mode === 'single');
      document.getElementById('btnBudget2ReportModeCompare').classList.toggle('active', mode === 'compare');
      renderBudget2ReportTable();
    }
    function onBudget2ReportFilterChange() {
      budget2ReportFilters.dimension = document.getElementById('budget2ReportDimension').value;
      budget2ReportFilters.budgetType = document.getElementById('budget2ReportType').value;
      budget2ReportFilters.year = document.getElementById('budget2ReportYear').value;
      budget2ReportFilters.month = document.getElementById('budget2ReportMonth').value;
      budget2ReportFilters.compareDimension = document.getElementById('budget2ReportCompareDimension').value;
      budget2ReportFilters.compareMetric = document.getElementById('budget2ReportCompareMetric').value;
      budget2ReportFilters.compareType = document.getElementById('budget2ReportCompareType').value;
      budget2ReportTablePage = 1;
      renderBudget2ReportTable();
    }
    function renderBudget2ReportTable() {
      const container = document.getElementById('budget2ReportTableContainer');
      if (!container || !budget2ReportsData) return;
      if (budget2ReportFilters.mode === 'compare') { renderBudget2ReportCompareTable(container); return; }

      const dim = budget2ReportFilters.dimension;
      const typeFilter = budget2ReportFilters.budgetType;
      const yearFilter = budget2ReportFilters.year;
      const monthFilter = budget2ReportFilters.month;

      if (dim === 'variance') {
        let rows = budget2ReportsData.variance || [];
        if (typeFilter) rows = rows.filter(r => r.budgetType === typeFilter);
        if (yearFilter) rows = rows.filter(r => r.budgetYear === Number(yearFilter));
        if (monthFilter) rows = rows.filter(r => r.budgetMonth === Number(monthFilter));
        const header = ['Nội dung', 'Công ty', 'Khối/Ban/Phòng', 'Tháng', 'Năm', 'Loại', 'Đã duyệt', 'Đã dùng', 'Còn lại'];
        budget2ReportExport = {
          header, filename: 'bao_cao_chenh_lech_ngan_sach.xlsx',
          rows: rows.map(r => [r.content, budget2CompanyName(r.companyId) || '', budget2OrgUnitName(r.orgUnitId) || '', r.budgetMonth, r.budgetYear, r.budgetType, r.approvedAmount, r.usedAmount, r.remaining])
        };
        const { pageRows, totalPages } = budget2ReportPaginate(rows);
        container.innerHTML = `<div class="overflow-x-auto border rounded"><table class="w-full text-xs border-collapse">
          <thead><tr class="bg-gray-100 text-left">
            <th class="border p-2">Nội dung</th><th class="border p-2">Công ty</th><th class="border p-2">Khối/Ban/Phòng</th><th class="border p-2 text-center">Tháng</th><th class="border p-2 text-center">Năm</th><th class="border p-2 text-center">Loại</th>
            <th class="border p-2 text-right">Đã duyệt</th><th class="border p-2 text-right">Đã dùng</th><th class="border p-2 text-right">Còn lại</th>
          </tr></thead>
          <tbody>${pageRows.length ? pageRows.map(r => `<tr>
            <td class="border p-2">${escapeHtml(r.content)}</td>
            <td class="border p-2">${escapeHtml(budget2CompanyName(r.companyId))}</td>
            <td class="border p-2">${escapeHtml(budget2OrgUnitName(r.orgUnitId))}</td>
            <td class="border p-2 text-center">${r.budgetMonth}</td>
            <td class="border p-2 text-center">${r.budgetYear}</td>
            <td class="border p-2 text-center">${budget2TypeBadge(r.budgetType)}</td>
            <td class="border p-2 text-right">${formatMoney(r.approvedAmount)}</td>
            <td class="border p-2 text-right">${formatMoney(r.usedAmount)}</td>
            <td class="border p-2 text-right font-bold ${r.remaining < 0 ? 'text-red-600' : ''}">${formatMoney(r.remaining)}</td>
          </tr>`).join('') : '<tr><td colspan="9" class="text-center p-3 text-gray-400 italic">Không có dữ liệu.</td></tr>'}</tbody>
        </table>${budget2ReportPaginationHtml(totalPages)}</div>`;
        return;
      }

      const dataSetMap = { company: budget2ReportsData.byCompany, companyType: budget2ReportsData.byCompanyType, orgUnit: budget2ReportsData.byOrgUnit, category: budget2ReportsData.byCategory, total: budget2ReportsData.total };
      let rows = dataSetMap[dim] || [];
      if (typeFilter) rows = rows.filter(r => r.budgetType === typeFilter);
      if (yearFilter) rows = rows.filter(r => r.budgetYear === Number(yearFilter));
      if (monthFilter) rows = rows.filter(r => r.budgetMonth === Number(monthFilter));
      // Nếu Tháng và/hoặc Năm để trống ("gộp"): cộng dồn các dòng cùng
      // nhóm/loại nhưng khác giá trị đã bỏ trống thành 1 dòng duy nhất. Khi cả
      // 2 đã chọn cụ thể, mỗi nhóm/loại vốn chỉ còn đúng 1 dòng nên gộp không
      // đổi kết quả — luôn chạy bước này cho gọn logic.
      const map = new Map();
      rows.forEach(r => {
        const key = `${r.groupKey ?? 'null'}|${r.budgetType}`;
        if (!map.has(key)) map.set(key, { groupKey: r.groupKey, budgetType: r.budgetType, proposed: 0, approved: 0, used: 0 });
        const agg = map.get(key);
        agg.proposed += r.proposed; agg.approved += r.approved; agg.used += r.used;
      });
      rows = [...map.values()];
      const labelFor = (r) => dim === 'company' ? (budget2CompanyName(r.groupKey) || '(Chưa gán công ty)') : (dim === 'companyType' ? (BUDGET2_COMPANY_TYPE_LABELS[r.groupKey] || r.groupKey) : (dim === 'orgUnit' ? (budget2OrgUnitName(r.groupKey) || '(Chưa gán đơn vị)') : (dim === 'category' ? (budget2CategoryLabel(r.groupKey) || '(Chưa gán danh mục)') : 'Toàn công ty')));
      const dimLabel = dim === 'company' ? 'Công ty' : (dim === 'companyType' ? 'Loại công ty' : (dim === 'orgUnit' ? 'Phòng/Ban/Khối' : (dim === 'category' ? 'Danh mục' : 'Phạm vi')));

      budget2ReportExport = {
        header: [dimLabel, 'Loại', 'Đề xuất', 'Phê duyệt', 'Sử dụng'],
        filename: 'bao_cao_ngan_sach_theo_ky.xlsx',
        rows: rows.map(r => [labelFor(r), r.budgetType, r.proposed, r.approved, r.used])
      };
      const { pageRows, totalPages } = budget2ReportPaginate(rows);
      container.innerHTML = `<div class="overflow-x-auto border rounded"><table class="w-full text-xs border-collapse">
        <thead><tr class="bg-gray-100 text-left">
          <th class="border p-2">${dimLabel}</th>
          <th class="border p-2 text-center">Loại</th>
          <th class="border p-2 text-right">Đề xuất</th><th class="border p-2 text-right">Phê duyệt</th><th class="border p-2 text-right">Sử dụng</th>
        </tr></thead>
        <tbody>${pageRows.length ? pageRows.map(r => `<tr>
          <td class="border p-2">${escapeHtml(labelFor(r))}</td>
          <td class="border p-2 text-center">${budget2TypeBadge(r.budgetType)}</td>
          <td class="border p-2 text-right">${formatMoney(r.proposed)}</td>
          <td class="border p-2 text-right">${formatMoney(r.approved)}</td>
          <td class="border p-2 text-right">${formatMoney(r.used)}</td>
        </tr>`).join('') : '<tr><td colspan="5" class="text-center p-3 text-gray-400 italic">Không có dữ liệu.</td></tr>'}</tbody>
      </table>${budget2ReportPaginationHtml(totalPages)}</div>`;
    }

    // So sánh nhiều kỳ: dựng bảng pivot — mỗi dòng là 1 nhóm (Công ty/Đơn
    // vị/Tổng) x Loại ngân sách, mỗi cột là 1 kỳ Tháng/Năm cụ thể (không phải
    // chỉ riêng năm), giá trị theo đúng 1 chỉ tiêu đã chọn (Đề xuất/Phê
    // duyệt/Sử dụng) — dùng chung cho cả 2 báo cáo "Phê duyệt so sánh" và
    // "Chi tiêu so sánh".
    function renderBudget2ReportCompareTable(container) {
      const dim = budget2ReportFilters.compareDimension;
      const metric = budget2ReportFilters.compareMetric;
      const typeFilter = budget2ReportFilters.compareType;
      const dataSetMap = { company: budget2ReportsData.byCompany, companyType: budget2ReportsData.byCompanyType, orgUnit: budget2ReportsData.byOrgUnit, category: budget2ReportsData.byCategory, total: budget2ReportsData.total };
      let rows = dataSetMap[dim] || [];
      if (typeFilter) rows = rows.filter(r => r.budgetType === typeFilter);

      const periodKey = (r) => `${r.budgetYear}-${String(r.budgetMonth).padStart(2, '0')}`;
      const periodLabel = (key) => { const [y, m] = key.split('-'); return `Tháng ${Number(m)}/${y}`; };
      const periods = [...new Set(rows.filter(r => r.budgetYear && r.budgetMonth).map(periodKey))].sort();
      const labelFor = (r) => dim === 'company' ? (budget2CompanyName(r.groupKey) || '(Chưa gán công ty)') : (dim === 'companyType' ? (BUDGET2_COMPANY_TYPE_LABELS[r.groupKey] || r.groupKey) : (dim === 'orgUnit' ? (budget2OrgUnitName(r.groupKey) || '(Chưa gán đơn vị)') : (dim === 'category' ? (budget2CategoryLabel(r.groupKey) || '(Chưa gán danh mục)') : 'Toàn công ty')));
      const dimLabel = dim === 'company' ? 'Công ty' : (dim === 'companyType' ? 'Loại công ty' : (dim === 'orgUnit' ? 'Phòng/Ban/Khối' : (dim === 'category' ? 'Danh mục' : 'Phạm vi')));
      const metricLabel = { proposed: 'Ngân sách đề xuất', approved: 'Ngân sách phê duyệt', used: 'Ngân sách chi tiêu' }[metric];

      const groupMap = new Map();
      rows.forEach(r => {
        if (!r.budgetYear || !r.budgetMonth) return;
        const key = `${r.groupKey ?? 'null'}|${r.budgetType}`;
        if (!groupMap.has(key)) groupMap.set(key, { groupKey: r.groupKey, budgetType: r.budgetType, byPeriod: {} });
        const pk = periodKey(r);
        groupMap.get(key).byPeriod[pk] = (groupMap.get(key).byPeriod[pk] || 0) + r[metric];
      });
      const groups = [...groupMap.values()];

      if (!periods.length || !groups.length) {
        container.innerHTML = `<div class="text-xs text-gray-400 italic p-4 border rounded">Chưa có dữ liệu ${metricLabel.toLowerCase()} để so sánh theo kỳ.</div>`;
        budget2ReportExport = { header: [], rows: [], filename: 'so_sanh_ngan_sach_nhieu_ky.xlsx' };
        return;
      }

      budget2ReportExport = {
        header: [dimLabel, 'Loại', ...periods.map(periodLabel), 'Tổng'],
        filename: `so_sanh_${metric}_nhieu_ky.xlsx`,
        rows: groups.map(g => {
          const values = periods.map(p => g.byPeriod[p] || 0);
          const total = values.reduce((s, v) => s + v, 0);
          return [labelFor(g), g.budgetType, ...values, total];
        })
      };

      const { pageRows: pageGroups, totalPages } = budget2ReportPaginate(groups);
      container.innerHTML = `
        <h3 class="text-sm font-bold text-gray-700 mb-1">${metricLabel} — so sánh theo từng kỳ Tháng/Năm</h3>
        <div class="overflow-x-auto border rounded"><table class="w-full text-xs border-collapse">
          <thead><tr class="bg-gray-100 text-left">
            <th class="border p-2">${dimLabel}</th><th class="border p-2 text-center">Loại</th>
            ${periods.map(p => `<th class="border p-2 text-right whitespace-nowrap">${periodLabel(p)}</th>`).join('')}
            <th class="border p-2 text-right">Tổng</th>
          </tr></thead>
          <tbody>${pageGroups.map(g => {
            const values = periods.map(p => g.byPeriod[p] || 0);
            const total = values.reduce((s, v) => s + v, 0);
            return `<tr>
              <td class="border p-2">${escapeHtml(labelFor(g))}</td>
              <td class="border p-2 text-center">${budget2TypeBadge(g.budgetType)}</td>
              ${values.map(v => `<td class="border p-2 text-right">${formatMoney(v)}</td>`).join('')}
              <td class="border p-2 text-right font-bold">${formatMoney(total)}</td>
            </tr>`;
          }).join('')}</tbody>
        </table>${budget2ReportPaginationHtml(totalPages)}</div>`;
    }
    function exportBudget2ReportXlsx() {
      if (!budget2ReportExport.rows.length) return showToast('Không có dữ liệu để xuất.', 'warning');
      downloadXlsxFile(budget2ReportExport.filename, budget2ReportExport.header, budget2ReportExport.rows);
    }

    // ============================================================
    // MODULE QUẢN LÝ HỢP ĐỒNG & BẢO LÃNH PHÁT HÀNH — độc lập hoàn toàn với
    // module Tài liệu (không dùng luồng duyệt nhiều bước theo phòng ban) và
    // License/Ngân sách, nhưng dùng chung danh mục Công ty (lic_companies,
    // tải qua /api/contracts/bootstrap) và Phòng ban (depts). Tự tải dữ liệu
    // 1 lần (ContractDB.loaded) khi vào tab, reload lại sau mỗi lần ghi.
    // ============================================================
    function canViewContractModule(p) {
      return !!(p.admin || p.contractManager || p.contractCreator || p.contractApprover || p.contractSelfApprove || p.contractViewer || p.contractDownloader || p.contractPrinter || p.contractDeptViewer || p.contractRelatedUnitViewer || p.contractCatalogManager || p.contractRelatedUnitManager);
    }
    // Thao tác tab "🔗 Đơn vị liên quan" — quyền RIÊNG (contractRelatedUnitManager),
    // CỐ Ý không gộp contractManager vào đây (khác với canManageContractCatalog):
    // tab này cho phép gán quyền xem hồ sơ của người khác cho 1 user, nên giữ
    // đúng gốc chỉ Admin + ai được cấp rõ quyền này, theo yêu cầu KHÔNG cấp
    // quyền quản lý module mà vẫn thao tác được tab này.
    function canManageRelatedUnits() {
      const p = currentUser.perms;
      return !!(p.admin || p.contractRelatedUnitManager);
    }
    const ContractDB = { companies: [], depts: [], contracts: [], addendums: [], guarantees: [], attachments: [], counterparties: [], issuers: [], createScope: { companyIds: null, deptNames: null }, loaded: false };
    const contractExpandedIds = new Set();
    const guaranteeExpandedIds = new Set();

    async function loadContractBootstrapData() {
      if (ContractDB.loaded) return;
      const data = await apiFetch('/api/contracts/bootstrap');
      ContractDB.companies = data.companies || [];
      ContractDB.depts = data.depts || [];
      ContractDB.contracts = data.contracts || [];
      ContractDB.addendums = data.addendums || [];
      ContractDB.guarantees = data.guarantees || [];
      ContractDB.attachments = data.attachments || [];
      ContractDB.counterparties = data.counterparties || [];
      ContractDB.issuers = data.issuers || [];
      ContractDB.createScope = data.createScope || { companyIds: null, deptNames: null };
      ContractDB.loaded = true;
      renderCtrCatalogDatalists();
    }
    async function reloadContractData() {
      ContractDB.loaded = false;
      await loadContractBootstrapData();
    }

    function switchContractSubTab(name) {
      document.getElementById('contractSubContracts').classList.toggle('hidden', name !== 'contracts');
      document.getElementById('contractSubGuarantees').classList.toggle('hidden', name !== 'guarantees');
      document.getElementById('contractSubReports').classList.toggle('hidden', name !== 'reports');
      document.getElementById('contractSubCatalog').classList.toggle('hidden', name !== 'catalog');
      document.getElementById('contractSubRelatedUnits').classList.toggle('hidden', name !== 'relatedunits');
      document.getElementById('btnContractSubContracts').classList.toggle('active', name === 'contracts');
      document.getElementById('btnContractSubGuarantees').classList.toggle('active', name === 'guarantees');
      document.getElementById('btnContractSubReports').classList.toggle('active', name === 'reports');
      document.getElementById('btnContractSubCatalog').classList.toggle('active', name === 'catalog');
      document.getElementById('btnContractSubRelatedUnits').classList.toggle('active', name === 'relatedunits');
      if (name === 'contracts') renderContractList();
      if (name === 'guarantees') renderGuaranteeFlatList();
      if (name === 'reports') renderContractReports();
      if (name === 'catalog') renderCtrCatalogLists();
      if (name === 'relatedunits') renderRelUnitTab();
    }

    // --- Danh mục "Đối tác" (Hợp đồng) / "Đơn vị phát hành" (Bảo lãnh) — từ
    // nay 2 trường này PHẢI chọn đúng tên có sẵn ở đây (input + datalist,
    // server validate khi lưu), không còn cho gõ tự do nữa. Quản lý CHỈ
    // contractManager/Admin (xem canManageContractCatalog). ---
    function canManageContractCatalog() {
      const p = currentUser.perms;
      return !!(p.admin || p.contractManager || p.contractCatalogManager);
    }
    function renderCtrCatalogDatalists() {
      const cpEl = document.getElementById('ctrCounterpartyDatalist');
      const isEl = document.getElementById('ctrIssuerDatalist');
      if (cpEl) cpEl.innerHTML = ContractDB.counterparties.filter(c => c.active).map(c => `<option value="${escapeJsAttr(c.name)}">`).join('');
      if (isEl) isEl.innerHTML = ContractDB.issuers.filter(i => i.active).map(i => `<option value="${escapeJsAttr(i.name)}">`).join('');
    }
    function renderCtrCatalogList(containerId, items, type) {
      const el = document.getElementById(containerId);
      if (!el) return;
      const canManage = canManageContractCatalog();
      el.innerHTML = items.length ? items.map(it => `
        <div class="flex justify-between items-center border-b py-1.5 text-xs">
          <span class="${it.active ? '' : 'text-gray-400 line-through'}">${escapeHtml(it.name)}</span>
          <div class="flex gap-2 items-center shrink-0">
            ${!it.active ? '<span class="badge text-[10px] font-bold text-gray-500 bg-gray-100 px-2 py-0.5 rounded-full">Ngừng dùng</span>' : ''}
            ${canManage ? `<button ${dc('renameCtrCatalogItem', type, it.id, it.name)} class="text-blue-600 hover:underline">Sửa</button>` : ''}
            ${canManage ? `<button ${dc('toggleCtrCatalogItem', type, it.id, !it.active)} class="${it.active ? 'text-amber-600' : 'text-emerald-600'} hover:underline">${it.active ? 'Ngừng dùng' : 'Dùng lại'}</button>` : ''}
          </div>
        </div>`).join('') : '<div class="text-xs text-gray-400 italic py-2">Chưa có mục nào.</div>';
    }
    function renderCtrCatalogLists() {
      renderCtrCatalogList('ctrCounterpartyList', ContractDB.counterparties, 'counterparties');
      renderCtrCatalogList('ctrIssuerList', ContractDB.issuers, 'issuers');
      const canManage = canManageContractCatalog();
      document.querySelectorAll('.ctrCatalogAddBox').forEach(el => el.classList.toggle('hidden', !canManage));
      // "Tải file mẫu"/"Xuất file" chỉ đọc, ai xem được tab Danh mục cũng dùng
      // được — riêng "Nhập file" (ghi dữ liệu) ẩn giống hệt box "+ Thêm" ở
      // trên nếu không có quyền quản lý danh mục.
      document.querySelectorAll('.ctrCatalogImportBtn').forEach(el => el.classList.toggle('hidden', !canManage));
    }
    async function addCtrCatalogItem(type) {
      const inputId = type === 'counterparties' ? 'ctrCatalogNewCounterparty' : 'ctrCatalogNewIssuer';
      const input = document.getElementById(inputId);
      const name = input.value.trim();
      if (!name) return;
      try {
        await apiFetch(`/api/contracts/${type}`, { method: 'POST', body: JSON.stringify({ name }) });
        input.value = '';
        showToast('Đã thêm vào danh mục.', 'success');
        await reloadContractData();
        renderCtrCatalogLists();
      } catch (err) { showToast(err.message, 'danger'); }
    }
    async function renameCtrCatalogItem(type, id, oldName) {
      const name = await showPrompt({ title: 'Sửa tên', message: 'Tên mới:', placeholder: oldName, defaultValue: oldName });
      if (name === null || !name.trim() || name.trim() === oldName) return;
      try {
        await apiFetch(`/api/contracts/${type}/${id}`, { method: 'PUT', body: JSON.stringify({ name: name.trim() }) });
        showToast('Đã cập nhật.', 'success');
        await reloadContractData();
        renderCtrCatalogLists();
      } catch (err) { showToast(err.message, 'danger'); }
    }
    async function toggleCtrCatalogItem(type, id, nextActive) {
      try {
        await apiFetch(`/api/contracts/${type}/${id}`, { method: 'PUT', body: JSON.stringify({ active: nextActive }) });
        showToast(nextActive ? 'Đã dùng lại.' : 'Đã ngừng dùng.', 'success');
        await reloadContractData();
        renderCtrCatalogLists();
      } catch (err) { showToast(err.message, 'danger'); }
    }

    // --- Tải file mẫu / Nhập file / Xuất file cho 2 danh mục Đối tác/Đơn vị
    // phát hành — cùng cơ chế downloadXlsxFile/readXlsxRows/
    // resolveXlsxDuplicateAction dùng chung cho mọi màn hình nhập Excel khác
    // trong hệ thống (Đầu mục CNTT, Tổ chức/Nhân viên License, Ngân sách).
    // Cột "Trạng thái" cho phép round-trip Xuất → sửa → Nhập lại để BẬT/TẮT
    // hàng loạt, không chỉ thêm mới.
    const CTR_CATALOG_SAMPLE_NAME = { counterparties: 'Công ty TNHH Ví dụ', issuers: 'Ngân hàng TMCP Ví dụ' };
    const CTR_CATALOG_XLSX_HEADER_KEYS = ['name', 'status'];
    const CTR_CATALOG_XLSX_HEADER_LABELS = ['Tên', 'Trạng thái'];
    function downloadCtrCatalogTemplate(type) {
      downloadXlsxFile(`mau_danh_muc_${type}.xlsx`, CTR_CATALOG_XLSX_HEADER_LABELS, [
        [CTR_CATALOG_SAMPLE_NAME[type], 'Đang dùng']
      ]);
    }
    function exportCtrCatalogXlsx(type) {
      const items = type === 'counterparties' ? ContractDB.counterparties : ContractDB.issuers;
      const rows = items.map(it => [it.name, it.active ? 'Đang dùng' : 'Ngừng dùng']);
      downloadXlsxFile(`danh_muc_${type}_export_${Date.now()}.xlsx`, CTR_CATALOG_XLSX_HEADER_LABELS, rows);
    }
    async function importCtrCatalogXlsx(type, e) {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const rows = await readXlsxRows(file, CTR_CATALOG_XLSX_HEADER_KEYS, CTR_CATALOG_XLSX_HEADER_LABELS);
        const payload = rows
          .map(r => ({ name: (r.name || '').trim(), active: String(r.status || '').trim().toLowerCase() !== 'ngừng dùng' }))
          .filter(r => r.name);
        if (!payload.length) return showToast('File không có dữ liệu hợp lệ.', 'warning');
        let result = await apiFetch(`/api/contracts/${type}/import`, { method: 'POST', body: JSON.stringify({ rows: payload }) });
        if (result.needsConfirmation) {
          const duplicateAction = await resolveXlsxDuplicateAction(result.duplicateCount, result.duplicateLabels);
          if (!duplicateAction) { e.target.value = ''; return; }
          result = await apiFetch(`/api/contracts/${type}/import`, { method: 'POST', body: JSON.stringify({ rows: payload, duplicateAction }) });
        }
        showToast(`Đã thêm ${result.created} mục mới${result.updated ? `, cập nhật ${result.updated}` : ''}${result.skipped ? `, bỏ qua ${result.skipped} dòng trùng` : ''}.`, 'success');
        reportImportErrors(result.errors);
        await reloadContractData();
        renderCtrCatalogLists();
      } catch (err) {
        showToast(err.message || 'Không thể nhập file Excel.', 'danger');
      }
      e.target.value = '';
    }

    // --- Tab "🔗 Đơn vị liên quan" (CHỈ Admin — sửa quyền user bắt buộc cần
    // Admin toàn hệ thống, xem ADMIN_ONLY_TABLES ở server.js). Trước đây việc
    // xem qua "Đơn vị liên quan" CHỈ tính theo đúng Phòng ban THẬT của người
    // xem (perms.contractRelatedUnitViewer + user.dept khớp related_depts
    // trên hồ sơ) — người nghỉ việc muốn "thay thế" bằng người khác CÙNG
    // phòng ban thật thì tự động có ngay, nhưng "thêm người ở phòng ban khác
    // cùng xem" thì không làm được mà không đụng Phòng ban thật của họ (ảnh
    // hưởng quyền module khác dùng chung field đó). Tab này quản lý 1 danh
    // sách Phòng ĐƯỢC GÁN THÊM riêng cho từng user
    // (perms.contractRelatedUnitExtraDepts), CỘNG DỒN (OR) với Phòng ban
    // thật — xem relatedDeptsIncludeUser/userRelatedUnitDeptNames ở
    // server.js, áp dụng đúng y hệt logic ở đây. Ghi qua đúng cơ chế
    // /api/sync/users sẵn có (gửi nguyên mảng DB.users), không thêm route
    // mới — vì vậy CHỈ Admin gọi được (ADMIN_ONLY_TABLES chặn contractManager).
    function userRelatedUnitDeptNames(u) {
      const extra = Array.isArray(u.perms && u.perms.contractRelatedUnitExtraDepts) ? u.perms.contractRelatedUnitExtraDepts : [];
      return [u.dept, ...extra.map(e => e.deptName)].filter(Boolean);
    }
    let relUnitSelectedUserId = null;
    function renderRelUnitTab() {
      document.getElementById('relUnitUserSearch').value = '';
      document.getElementById('relUnitUserSuggestions').innerHTML = '';
      relUnitSelectedUserId = null;
      document.getElementById('relUnitUserPanel').innerHTML = '';
      renderRelUnitGroupList();
    }
    function onRelUnitUserSearchInput() {
      const search = document.getElementById('relUnitUserSearch').value.trim().toLowerCase();
      const box = document.getElementById('relUnitUserSuggestions');
      if (!search) { box.innerHTML = ''; return; }
      const matches = DB.users.filter(u => `${u.username} ${u.name}`.toLowerCase().includes(search)).slice(0, 8);
      box.innerHTML = matches.length ? `<div class="border rounded mt-1 bg-white shadow-sm">${matches.map(u => `
        <div ${dc('selectRelUnitUser', u.id)} class="px-2 py-1.5 text-xs hover:bg-gray-50 cursor-pointer flex gap-2">
          <span class="font-mono font-bold text-blue-900">${escapeHtml(u.username)}</span><span>${escapeHtml(u.name)}</span><span class="text-gray-400">${escapeHtml(u.dept || '')}</span>
        </div>`).join('')}</div>` : '<div class="text-xs text-gray-400 italic mt-1">Không tìm thấy.</div>';
    }
    function selectRelUnitUser(id) {
      relUnitSelectedUserId = Number(id);
      relUnitCopySourceId = null;
      document.getElementById('relUnitUserSuggestions').innerHTML = '';
      const u = DB.users.find(x => x.id === relUnitSelectedUserId);
      if (u) document.getElementById('relUnitUserSearch').value = `${u.username} — ${u.name}`;
      resetRelatedDeptsState('relUnitGrant');
      renderRelUnitUserPanel();
    }
    function renderRelUnitUserPanel() {
      const panel = document.getElementById('relUnitUserPanel');
      const u = DB.users.find(x => x.id === relUnitSelectedUserId);
      if (!u) { panel.innerHTML = ''; return; }
      const extra = Array.isArray(u.perms && u.perms.contractRelatedUnitExtraDepts) ? u.perms.contractRelatedUnitExtraDepts : [];
      const names = userRelatedUnitDeptNames(u);
      const groups = allRelatedUnitGroups();
      const rows = names.map(deptName => {
        const isReal = u.dept === deptName;
        const extraEntry = extra.find(e => e.deptName === deptName);
        const dept = ContractDB.depts.find(d => d.name === deptName);
        const companyId = extraEntry ? extraEntry.companyId : (dept ? dept.companyId : null);
        const recCount = (groups.find(g => g.deptName === deptName) || { records: [] }).records.length;
        return `<div class="flex justify-between items-center border-b py-1.5 text-xs">
          <span>${escapeHtml(deptName)}${companyId ? ` <span class="text-gray-400">(${escapeHtml(companyNameById(companyId))})</span>` : ''} <span class="text-[10px] font-bold ${isReal ? 'text-gray-500 bg-gray-100' : 'text-amber-700 bg-amber-100'} px-2 py-0.5 rounded-full ml-1">${isReal ? 'theo Phòng ban thật' : 'gán thêm riêng'}</span> <span class="text-gray-400">· ${recCount} hồ sơ</span></span>
          ${!isReal ? `<button ${dc('removeRelUnitExtraDept', u.id, companyId || '', deptName)} class="text-red-500 hover:underline">✕ Gỡ</button>` : ''}
        </div>`;
      }).join('');
      panel.innerHTML = `
        <div class="border-t pt-3 mt-1">
          <div class="font-bold text-sm mb-2">${escapeHtml(u.name)} <span class="text-gray-400 font-normal text-xs">— ${escapeHtml(u.dept || 'Chưa gán Phòng')}</span></div>
          ${!u.perms || !u.perms.contractRelatedUnitViewer ? `<div class="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1 mb-2">⚠️ Người này CHƯA bật quyền "Đơn vị liên quan được xem" — dù gán thêm Phòng ở đây vẫn không xem được gì cho tới khi bật quyền đó (Sửa người dùng).</div>` : ''}
          ${names.length ? rows : '<div class="text-xs text-gray-400 italic py-1">Chưa xem được Đơn vị liên quan nào.</div>'}
          <div class="mt-2">
            <div id="relUnitGrantRelatedDeptsBox" class="related-dept-box"></div>
            <div class="related-dept-add-btn" data-evt-click="addRelatedDeptRow" data-args='["relUnitGrant"]'>+ Thêm đơn vị liên quan</div>
            <button data-evt-click="confirmRelUnitGrantForUser" data-args='[]' class="btn-primary px-3 py-1.5 rounded text-xs font-semibold mt-2">Xác nhận gán thêm</button>
          </div>
          <div class="mt-3 pt-3 border-t">
            <div class="text-xs font-semibold text-gray-600 mb-1">📋 Sao chép Đơn vị liên quan từ người khác</div>
            <input id="relUnitCopySourceSearch" type="text" data-evt-input="onRelUnitCopySourceSearchInput" data-args='[]' placeholder="Gõ tên người nguồn để sao chép từ họ..." class="w-full border p-1.5 rounded text-xs">
            <div id="relUnitCopySourceSuggestions" class="mt-1"></div>
            <div id="relUnitCopySourceSummary" class="mt-1"></div>
          </div>
        </div>`;
      renderRelatedDeptsBox('relUnitGrant');
      renderRelUnitCopySourceSummary();
    }
    // Gộp Phòng ban thật + danh sách gán thêm riêng của 1 user thành 1 mảng
    // {companyId, deptName} đầy đủ — dùng để sao chép nguyên vẹn sang người
    // khác (nút "📋 Sao chép Đơn vị liên quan từ người khác").
    function userRelatedUnitEntries(u) {
      const extra = Array.isArray(u.perms && u.perms.contractRelatedUnitExtraDepts) ? u.perms.contractRelatedUnitExtraDepts : [];
      const entries = [...extra];
      if (u.dept && !entries.some(e => e.deptName === u.dept)) {
        const dept = ContractDB.depts.find(d => d.name === u.dept);
        entries.push({ companyId: dept ? dept.companyId : null, deptName: u.dept });
      }
      return entries;
    }
    let relUnitCopySourceId = null;
    function onRelUnitCopySourceSearchInput() {
      const search = document.getElementById('relUnitCopySourceSearch').value.trim().toLowerCase();
      const box = document.getElementById('relUnitCopySourceSuggestions');
      relUnitCopySourceId = null;
      document.getElementById('relUnitCopySourceSummary').innerHTML = '';
      if (!search) { box.innerHTML = ''; return; }
      const matches = DB.users.filter(u => u.id !== relUnitSelectedUserId && `${u.username} ${u.name}`.toLowerCase().includes(search)).slice(0, 8);
      box.innerHTML = matches.length ? `<div class="border rounded mt-1 bg-white shadow-sm">${matches.map(u => `
        <div ${dc('selectRelUnitCopySource', u.id)} class="px-2 py-1.5 text-xs hover:bg-gray-50 cursor-pointer flex gap-2">
          <span class="font-mono font-bold text-blue-900">${escapeHtml(u.username)}</span><span>${escapeHtml(u.name)}</span><span class="text-gray-400">${escapeHtml(u.dept || '')}</span>
        </div>`).join('')}</div>` : '<div class="text-xs text-gray-400 italic mt-1">Không tìm thấy.</div>';
    }
    function selectRelUnitCopySource(id) {
      relUnitCopySourceId = Number(id);
      document.getElementById('relUnitCopySourceSuggestions').innerHTML = '';
      const u = DB.users.find(x => x.id === relUnitCopySourceId);
      if (u) document.getElementById('relUnitCopySourceSearch').value = `${u.username} — ${u.name}`;
      renderRelUnitCopySourceSummary();
    }
    function renderRelUnitCopySourceSummary() {
      const box = document.getElementById('relUnitCopySourceSummary');
      if (!box) return;
      const src = DB.users.find(x => x.id === relUnitCopySourceId);
      const dest = DB.users.find(x => x.id === relUnitSelectedUserId);
      if (!src || !dest) { box.innerHTML = ''; return; }
      const entries = userRelatedUnitEntries(src);
      box.innerHTML = `<div class="text-[11px] bg-indigo-50 border border-indigo-200 text-indigo-800 rounded px-2 py-1.5 mt-1">
        ${entries.length ? `Nguồn <b>${escapeHtml(src.name)}</b> đang xem được ${entries.length} Đơn vị liên quan: ${entries.map(e => escapeHtml(e.deptName)).join(', ')}.` : `<b>${escapeHtml(src.name)}</b> chưa xem được Đơn vị liên quan nào — không có gì để sao chép.`}
        ${entries.length ? `<button data-evt-click="confirmRelUnitCopyFromUser" data-args='[]' class="btn-primary px-3 py-1 rounded text-[11px] font-semibold mt-1.5 block">Sao chép ${entries.length} mục vào ${escapeHtml(dest.name)}</button>` : ''}
      </div>`;
    }
    async function confirmRelUnitCopyFromUser() {
      const dest = DB.users.find(x => x.id === relUnitSelectedUserId);
      const src = DB.users.find(x => x.id === relUnitCopySourceId);
      if (!dest || !src) return;
      const srcEntries = userRelatedUnitEntries(src);
      if (!srcEntries.length) return;
      const existing = Array.isArray(dest.perms && dest.perms.contractRelatedUnitExtraDepts) ? dest.perms.contractRelatedUnitExtraDepts : [];
      const merged = [...existing];
      srcEntries.forEach(e => { if (!merged.some(m => m.deptName === e.deptName)) merged.push(e); });
      const ok = await saveUserPermsPatch(dest.id, { contractRelatedUnitExtraDepts: merged, contractRelatedUnitViewer: true });
      if (!ok) return;
      showToast(`Đã sao chép ${srcEntries.length} Đơn vị liên quan từ ${src.name} sang ${dest.name}.`, 'success');
      relUnitCopySourceId = null;
      selectRelUnitUser(dest.id);
      renderRelUnitGroupList();
    }
    // Lưu patch quyền cho 1 user, qua đúng cơ chế /api/sync/users (gửi
    // NGUYÊN mảng DB.users, chỉ Admin gọi được) — không đụng field khác.
    // Dùng API riêng /api/contracts/related-units/patch (KHÔNG qua
    // syncStorage('users')/api/sync/users — bảng users chỉ Admin thật mới
    // được ghi) để người có quyền RIÊNG contractRelatedUnitManager (không
    // cần contractManager/Admin) vẫn thao tác được, đúng theo yêu cầu không
    // cấp quyền quản lý module mà vẫn gán được "Đơn vị liên quan".
    async function saveUserPermsPatch(userId, permsPatch) {
      const prevUsers = DB.users;
      DB.users = DB.users.map(u => u.id === userId ? { ...u, perms: { ...u.perms, ...permsPatch } } : u);
      try {
        await apiFetch('/api/contracts/related-units/patch', {
          method: 'POST',
          body: JSON.stringify({ userId, extraDepts: permsPatch.contractRelatedUnitExtraDepts, viewer: permsPatch.contractRelatedUnitViewer === true })
        });
      } catch (e) {
        DB.users = prevUsers;
        showToast('Lỗi lưu Đơn vị liên quan: ' + e.message, 'danger');
        return false;
      }
      logSystemAction('USER_MGM', 'EDIT_RELATED_UNIT', `Sửa "Đơn vị liên quan được gán thêm" cho user id=${userId}`, 'SUCCESS');
      return true;
    }
    async function confirmRelUnitGrantForUser() {
      const rows = getRelatedDeptsForSave('relUnitGrant');
      if (!rows.length) return showToast('Chưa chọn đơn vị liên quan nào.', 'warning');
      const u = DB.users.find(x => x.id === relUnitSelectedUserId);
      if (!u) return;
      const existing = Array.isArray(u.perms && u.perms.contractRelatedUnitExtraDepts) ? u.perms.contractRelatedUnitExtraDepts : [];
      const merged = [...existing];
      rows.forEach(r => { if (!merged.some(e => e.deptName === r.deptName)) merged.push(r); });
      const ok = await saveUserPermsPatch(u.id, { contractRelatedUnitExtraDepts: merged, contractRelatedUnitViewer: true });
      if (!ok) return;
      showToast('Đã gán thêm Đơn vị liên quan.', 'success');
      selectRelUnitUser(u.id);
      renderRelUnitGroupList();
    }
    async function removeRelUnitExtraDept(userId, companyId, deptName) {
      userId = Number(userId);
      const u = DB.users.find(x => x.id === userId);
      if (!u) return;
      const existing = Array.isArray(u.perms && u.perms.contractRelatedUnitExtraDepts) ? u.perms.contractRelatedUnitExtraDepts : [];
      const next = existing.filter(e => e.deptName !== deptName);
      const ok = await saveUserPermsPatch(u.id, { contractRelatedUnitExtraDepts: next });
      if (!ok) return;
      showToast('Đã gỡ.', 'success');
      if (relUnitSelectedUserId === userId) selectRelUnitUser(userId);
      renderRelUnitGroupList();
    }
    // Tổng hợp mọi Phòng từng được gắn "Đơn vị liên quan" trên bất kỳ Hợp
    // đồng/Phụ lục/Bảo lãnh nào — mỗi Phòng là 1 "nhóm" để quản lý thành viên.
    function allRelatedUnitGroups() {
      const map = new Map();
      const addFrom = (arr, type) => arr.forEach(rec => (rec.relatedDepts || []).forEach(rd => {
        const key = `${rd.companyId}|||${rd.deptName}`;
        if (!map.has(key)) map.set(key, { companyId: rd.companyId, deptName: rd.deptName, records: [] });
        map.get(key).records.push({ type, rec });
      }));
      addFrom(ContractDB.contracts, 'CONTRACT');
      addFrom(ContractDB.addendums, 'ADDENDUM');
      addFrom(ContractDB.guarantees, 'GUARANTEE');
      return Array.from(map.values());
    }
    const relUnitGroupExpandedKeys = new Set();
    function toggleRelUnitGroupExpand(key) {
      if (relUnitGroupExpandedKeys.has(key)) relUnitGroupExpandedKeys.delete(key); else relUnitGroupExpandedKeys.add(key);
      renderRelUnitGroupList();
    }
    const CTR_RECORD_TYPE_LABEL = { CONTRACT: 'Hợp đồng', ADDENDUM: 'Phụ lục', GUARANTEE: 'Bảo lãnh' };
    function renderRelUnitGroupList() {
      const container = document.getElementById('relUnitGroupList');
      const groups = allRelatedUnitGroups();
      if (!groups.length) { container.innerHTML = '<div class="text-xs text-gray-400 italic py-2">Chưa có Hợp đồng/Phụ lục/Bảo lãnh nào gắn "Đơn vị liên quan".</div>'; return; }
      container.innerHTML = groups.map(g => {
        const key = `${g.companyId}|||${g.deptName}`;
        const expanded = relUnitGroupExpandedKeys.has(key);
        const members = DB.users.filter(u => u.perms && u.perms.contractRelatedUnitViewer && userRelatedUnitDeptNames(u).includes(g.deptName));
        return `
        <div class="border rounded-lg p-3 mb-2">
          <div class="flex justify-between items-center flex-wrap gap-1">
            <div>
              <span class="font-bold text-sm">${escapeHtml(g.deptName)}</span>
              <span class="text-gray-400 text-xs">— ${escapeHtml(companyNameById(g.companyId))}</span>
            </div>
            <div class="flex gap-1.5 items-center">
              <span class="text-[10px] font-bold text-indigo-700 bg-indigo-100 px-2 py-0.5 rounded-full whitespace-nowrap">${g.records.length} hồ sơ</span>
              <span class="text-[10px] font-bold text-emerald-700 bg-emerald-100 px-2 py-0.5 rounded-full whitespace-nowrap">${members.length} người xem được</span>
              <button ${dc('toggleRelUnitGroupExpand', key)} class="text-blue-600 text-xs hover:underline">${expanded ? '▾ Thu gọn' : '▸ Mở rộng'}</button>
            </div>
          </div>
          ${expanded ? `
            <div class="mt-2 pt-2 border-t">
              <div class="text-xs font-semibold text-gray-600 mb-1">Người dùng xem được (${members.length})</div>
              ${members.length ? members.map(u => `
                <div class="flex justify-between items-center border-b py-1 text-xs">
                  <span>${escapeHtml(u.name)} <span class="text-gray-400">(${escapeHtml(u.username)})</span> <span class="text-[10px] font-bold ${u.dept === g.deptName ? 'text-gray-500 bg-gray-100' : 'text-amber-700 bg-amber-100'} px-2 py-0.5 rounded-full ml-1">${u.dept === g.deptName ? 'theo Phòng ban thật' : 'gán thêm riêng'}</span></span>
                  ${u.dept !== g.deptName ? `<button ${dc('removeRelUnitExtraDept', u.id, g.companyId, g.deptName)} class="text-red-500 hover:underline">✕ Gỡ</button>` : ''}
                </div>`).join('') : '<div class="text-xs text-gray-400 italic">Chưa có ai xem được.</div>'}
              <button ${dc('openRelUnitAssignUsersModal', g.companyId, g.deptName)} class="text-xs font-semibold text-blue-600 hover:underline mt-2">+ Thêm người dùng</button>
              <div class="text-xs font-semibold text-gray-600 mt-3 mb-1">Hồ sơ liên quan (${g.records.length})</div>
              <div class="max-h-40 overflow-y-auto space-y-1">
                ${g.records.map(({ type, rec }) => `<div class="text-[11px] text-gray-600">[${CTR_RECORD_TYPE_LABEL[type]}] ${escapeHtml(rec.code)} — ${escapeHtml(rec.name)}</div>`).join('')}
              </div>
            </div>` : ''}
        </div>`;
      }).join('');
    }
    let relUnitAssignSelectedIds = new Set();
    function openRelUnitAssignUsersModal(companyId, deptName) {
      document.getElementById('relUnitAssignCompanyId').value = companyId;
      document.getElementById('relUnitAssignDeptName').value = deptName;
      document.getElementById('relUnitAssignModalTitle').textContent = `+ Thêm người dùng xem "${deptName}"`;
      document.getElementById('relUnitAssignUserSearch').value = '';
      relUnitAssignSelectedIds = new Set();
      renderRelUnitAssignUserList();
      document.getElementById('relUnitAssignUsersModal').classList.remove('hidden');
    }
    function closeRelUnitAssignUsersModal() { document.getElementById('relUnitAssignUsersModal').classList.add('hidden'); }
    function onRelUnitAssignSearchInput() { renderRelUnitAssignUserList(); }
    function renderRelUnitAssignUserList() {
      const deptName = document.getElementById('relUnitAssignDeptName').value;
      const search = document.getElementById('relUnitAssignUserSearch').value.trim().toLowerCase();
      let users = DB.users.filter(u => !userRelatedUnitDeptNames(u).includes(deptName));
      if (search) users = users.filter(u => `${u.username} ${u.name}`.toLowerCase().includes(search));
      const list = document.getElementById('relUnitAssignUserList');
      list.innerHTML = users.length ? users.map(u => `
        <label class="flex items-center gap-2 px-2 py-1.5 border-b hover:bg-gray-50 cursor-pointer text-xs">
          <input type="checkbox" ${dchg('toggleRelUnitAssignUserSelect', u.id, LIVE_CHECKED)} ${relUnitAssignSelectedIds.has(u.id) ? 'checked' : ''}>
          <span class="font-mono font-bold text-blue-900">${escapeHtml(u.username)}</span>
          <span class="font-semibold">${escapeHtml(u.name)}</span>
          <span class="text-gray-400">${escapeHtml(u.dept || '')}</span>
        </label>`).join('') : '<p class="text-xs text-gray-400 italic text-center p-3">Không tìm thấy người dùng nào.</p>';
    }
    function toggleRelUnitAssignUserSelect(id, checked) {
      id = Number(id);
      if (checked) relUnitAssignSelectedIds.add(id); else relUnitAssignSelectedIds.delete(id);
      document.getElementById('relUnitAssignSelectedCount').textContent = `Đã chọn: ${relUnitAssignSelectedIds.size} người`;
    }
    async function confirmRelUnitAssignUsers() {
      if (relUnitAssignSelectedIds.size === 0) return showToast('Chưa chọn người dùng nào.', 'warning');
      const companyId = Number(document.getElementById('relUnitAssignCompanyId').value);
      const deptName = document.getElementById('relUnitAssignDeptName').value;
      const userIds = Array.from(relUnitAssignSelectedIds);
      // Gọi API riêng /api/contracts/related-units/assign-bulk (KHÔNG qua
      // syncStorage('users')) — xem chú thích ở saveUserPermsPatch.
      let result;
      try {
        result = await apiFetch('/api/contracts/related-units/assign-bulk', {
          method: 'POST',
          body: JSON.stringify({ userIds, companyId, deptName })
        });
      } catch (e) {
        showToast('Lỗi gán Đơn vị liên quan: ' + e.message, 'danger');
        return;
      }
      userIds.forEach(id => {
        DB.users = DB.users.map(u => {
          if (u.id !== id) return u;
          const existing = Array.isArray(u.perms && u.perms.contractRelatedUnitExtraDepts) ? u.perms.contractRelatedUnitExtraDepts : [];
          const merged = existing.some(e => Number(e.companyId) === companyId && e.deptName === deptName) ? existing : [...existing, { companyId, deptName }];
          return { ...u, perms: { ...u.perms, contractRelatedUnitExtraDepts: merged, contractRelatedUnitViewer: true } };
        });
      });
      const count = result && result.count !== undefined ? result.count : userIds.length;
      logSystemAction('USER_MGM', 'EDIT_RELATED_UNIT', `Gán thêm ${count} người dùng xem Đơn vị liên quan "${deptName}"`, 'SUCCESS');
      showToast(`Đã thêm ${count} người dùng.`, 'success');
      closeRelUnitAssignUsersModal();
      renderRelUnitGroupList();
      if (relUnitSelectedUserId) renderRelUnitUserPanel();
    }

    function contractStatusBadge(status) {
      if (status === 'APPROVED') return `<span class="text-[10px] font-bold text-success-700 bg-success-100 px-2 py-0.5 rounded-full whitespace-nowrap">Đang hiệu lực</span>`;
      if (status === 'REJECTED') return `<span class="text-[10px] font-bold text-danger-700 bg-danger-100 px-2 py-0.5 rounded-full whitespace-nowrap">Từ chối</span>`;
      if (status === 'REPLACED') return `<span class="text-[10px] font-bold text-gray-600 bg-gray-200 px-2 py-0.5 rounded-full whitespace-nowrap">Đã thay thế</span>`;
      if (status === 'TERMINATED') return `<span class="text-[10px] font-bold text-slate-700 bg-slate-200 px-2 py-0.5 rounded-full whitespace-nowrap">Đã thanh lý</span>`;
      if (status === 'EXPIRED') return `<span class="text-[10px] font-bold text-red-700 bg-red-100 px-2 py-0.5 rounded-full whitespace-nowrap">Hết hạn</span>`;
      if (status === 'INACTIVE') return `<span class="text-[10px] font-bold text-purple-700 bg-purple-100 px-2 py-0.5 rounded-full whitespace-nowrap">Hết hiệu lực</span>`;
      if (status === 'OBLIGATION_END') return `<span class="text-[10px] font-bold text-rose-800 bg-rose-100 px-2 py-0.5 rounded-full whitespace-nowrap">Chấm dứt nghĩa vụ bảo lãnh</span>`;
      return `<span class="text-[10px] font-bold text-amber-700 bg-amber-100 px-2 py-0.5 rounded-full whitespace-nowrap">Chờ duyệt</span>`;
    }
    // Sửa được khi đang Chờ duyệt/Đang hiệu lực/Hết hạn/Từ chối — KHÔNG sửa
    // được bản ghi ở trạng thái cuối (Thanh lý/Đã thay thế/Hết hiệu lực/Chấm
    // dứt nghĩa vụ bảo lãnh), dùng "⇄ Thay thế" nếu cần thay đổi nội dung/
    // liên kết thay vì sửa trực tiếp.
    const CONTRACT_LOCKED_STATUSES = new Set(['TERMINATED', 'REPLACED', 'INACTIVE', 'OBLIGATION_END']);
    function canEditContractRecord(status) { return !CONTRACT_LOCKED_STATUSES.has(status); }
    // Quét toàn bộ cây Phụ lục + Bảo lãnh (mọi cấp, kể cả bảo lãnh con) của 1
    // Hợp đồng, trả về true nếu có ÍT NHẤT 1 phần tử đang "Đã thay thế" —
    // dùng cho bộ lọc "⇄ Có Phụ lục/Bảo lãnh đã thay thế" ở tab Hợp đồng.
    function contractHasReplacedInTree(contractId) {
      if (ContractDB.addendums.some(a => a.contractId === contractId && a.status === 'REPLACED')) return true;
      const addendumIds = ContractDB.addendums.filter(a => a.contractId === contractId).map(a => a.id);
      const rootGuaranteeIds = ContractDB.guarantees
        .filter(g => g.contractId === contractId || (g.addendumId && addendumIds.includes(g.addendumId)))
        .map(g => g.id);
      const stack = [...rootGuaranteeIds];
      const visited = new Set();
      while (stack.length) {
        const gid = stack.pop();
        if (visited.has(gid)) continue;
        visited.add(gid);
        const g = ContractDB.guarantees.find(x => x.id === gid);
        if (g && g.status === 'REPLACED') return true;
        ContractDB.guarantees.filter(x => x.parentGuaranteeId === gid).forEach(ch => stack.push(ch.id));
      }
      return false;
    }
    // Tìm kiếm ở tab Hợp đồng: ngoài mã/tên/đối tác/mã hợp đồng gốc của
    // chính Hợp đồng, khớp luôn nếu bất kỳ Phụ lục/Bảo lãnh nào (mọi cấp)
    // bên trong có "Mã gốc" khớp — người quản lý tìm theo mã giấy/bên ngoài
    // trước tiên, không nhớ nó thuộc Hợp đồng/Phụ lục/Bảo lãnh nào.
    function contractTreeOriginalCodeMatches(contractId, search) {
      const addendums = ContractDB.addendums.filter(a => a.contractId === contractId);
      if (addendums.some(a => (a.originalCode || '').toLowerCase().includes(search))) return true;
      const addendumIds = addendums.map(a => a.id);
      const rootGuaranteeIds = ContractDB.guarantees
        .filter(g => g.contractId === contractId || (g.addendumId && addendumIds.includes(g.addendumId)))
        .map(g => g.id);
      const stack = [...rootGuaranteeIds];
      const visited = new Set();
      while (stack.length) {
        const gid = stack.pop();
        if (visited.has(gid)) continue;
        visited.add(gid);
        const g = ContractDB.guarantees.find(x => x.id === gid);
        if (g && (g.originalCode || '').toLowerCase().includes(search)) return true;
        ContractDB.guarantees.filter(x => x.parentGuaranteeId === gid).forEach(ch => stack.push(ch.id));
      }
      return false;
    }
    // Dòng nổi bật "✎ Đã sửa — chờ duyệt lại" cho người duyệt thấy NGAY trường
    // nào đổi từ gì sang gì (phản hồi người dùng: phải biết rõ sửa cái gì mới
    // quyết định duyệt hay không) — record.lastEdit do server gắn sẵn (xem
    // GET /api/contracts/bootstrap), chỉ có khi đang Chờ duyệt VÀ là lần sửa
    // lại (không phải lần đầu gửi duyệt).
    function renderPendingEditNote(record) {
      if (!record.lastEdit || !record.lastEdit.length) return '';
      const parts = record.lastEdit.map(f => `<b>${escapeHtml(f.fieldLabel)}</b>: ${escapeHtml(f.oldValue)} → ${escapeHtml(f.newValue)}`).join('; ');
      return `<div class="text-[11px] bg-amber-50 border border-amber-200 text-amber-800 rounded px-2 py-1 mt-1">✎ Đã sửa — chờ duyệt lại: ${parts}</div>`;
    }
    // Dòng nổi bật "⇄ Bản thay thế cho" — ghi rõ ĐÚNG mã + tên bản cũ (trước
    // đây chỉ ghi số ID trần "#12", không nói lên được gì) để người duyệt biết
    // ngay đây là bản thay cho hồ sơ nào.
    function renderReplaceNote(replacesId, lookupArray) {
      if (!replacesId) return '';
      const old = lookupArray.find(x => x.id === replacesId);
      const label = old ? `${escapeHtml(old.code)} — ${escapeHtml(old.name)}` : `#${replacesId}`;
      return `<div class="text-[11px] bg-indigo-50 border border-indigo-200 text-indigo-800 rounded px-2 py-1 mt-1">⇄ Bản thay thế cho: <b>${label}</b></div>`;
    }
    function canApproveContractItem(item) {
      const p = currentUser.perms;
      if (p.admin || p.contractManager || p.contractApprover) return true;
      if (item.createdBy === currentUser.username && p.contractSelfApprove) return true;
      return false;
    }
    function canWriteContract() {
      const p = currentUser.perms;
      return !!(p.admin || p.contractManager || p.contractCreator);
    }
    function canTerminateContract() {
      const p = currentUser.perms;
      return !!(p.admin || p.contractManager);
    }
    function canDownloadContractAttachment() {
      const p = currentUser.perms;
      return !!(p.admin || p.contractManager || p.contractDownloader);
    }
    function canPrintContract() {
      const p = currentUser.perms;
      return !!(p.admin || p.contractManager || p.contractPrinter);
    }
    function companyNameById(id) { const c = ContractDB.companies.find(x => x.id === Number(id)); return c ? c.name : '—'; }

    // --- Đính kèm: hiển thị (xem/tải link trực tiếp) — upload thực hiện ngay
    // khi tạo bản ghi (2 bước: tạo bản ghi -> upload theo id trả về). Không
    // còn xóa trực tiếp 1 file đính kèm (phản hồi người dùng: khóa với TẤT CẢ
    // kể cả Admin, ở MỌI trạng thái kể cả Chờ duyệt) — cần thay file thì tạo
    // Phụ lục/Bảo lãnh "⇄ Thay thế" (giữ nguyên bản cũ để tham chiếu), hoặc
    // Admin xóa cả bản ghi (cascade) nếu thật sự cần dọn hẳn.
    function renderAttachmentList(recordType, recordId) {
      const atts = ContractDB.attachments.filter(a => a.recordType === recordType && a.recordId === recordId);
      if (atts.length === 0) return '';
      const groups = [{ key: 'MAIN', label: '📎 Đính kèm' }, { key: 'PROPOSAL', label: '📑 Tờ trình đính kèm' }];
      return groups.map(grp => {
        const items = atts.filter(a => a.attachmentGroup === grp.key);
        if (items.length === 0) return '';
        return `<div class="mt-1.5"><div class="text-[10px] font-semibold text-gray-500 mb-1">${grp.label}:</div> ${items.map(a => `
          <div class="inline-flex items-center gap-2.5 flex-wrap bg-gray-50 border rounded-lg px-2.5 py-1.5 mr-1 mb-1">
            <span class="text-[12px] font-medium text-gray-700">${escapeHtml(a.fileName)}</span>
            <button ${dc('openContractAttachmentView', a.id)} class="text-[12px] font-bold text-blue-700 whitespace-nowrap cursor-pointer hover:underline">👁 Xem</button>
            ${canDownloadContractAttachment() ? `<a href="/api/contracts/attachments/${a.id}/download" class="text-[12px] font-bold text-emerald-700 whitespace-nowrap cursor-pointer hover:underline">⬇ Tải</a>` : ''}
            ${canPrintContract() ? `<button ${dc('printSingleContractAttachment', a.id)} class="text-[12px] font-bold text-indigo-700 whitespace-nowrap cursor-pointer hover:underline">🖨️ In</button>` : ''}
            <span class="text-gray-300" title="Không thể xóa trực tiếp file đã tải lên — tạo Phụ lục/Bảo lãnh &quot;⇄ Thay thế&quot; nếu cần thay nội dung">🔒</span>
          </div>`).join('')}</div>`;
      }).join('');
    }

    // --- Xem file đính kèm trực tiếp online (modal "Protected Viewer") — PDF/
    // Ảnh hiển thị thẳng qua blob; Word (.docx) chuyển sang HTML bằng
    // mammoth.js; Excel (.xlsx) đọc bằng ExcelJS và dựng thành bảng HTML. Giữ
    // nguyên quyền Xem đã có — server vẫn tự kiểm tra lại ở GET .../view.
    let contractAttViewObjectUrl = null;
    let contractAttViewWorkbook = null;
    let contractAttViewSheetIdx = 0;
    let contractAttViewCurrentExt = '';
    const CONTRACT_ATT_PRINTABLE_EXT = ['pdf', 'jpg', 'jpeg', 'png', 'gif', 'docx', 'xlsx'];
    function contractAttFileExt(fileName) {
      const m = /\.([a-zA-Z0-9]+)$/.exec(String(fileName || '').trim());
      return m ? m[1].toLowerCase() : '';
    }
    async function fetchContractAttachmentBlob(id) {
      const res = await fetch(`/api/contracts/attachments/${id}/view`, { credentials: 'same-origin' });
      if (!res.ok) {
        if (res.status === 401) showLoginScreen();
        let msg = `Lỗi HTTP ${res.status}`;
        try { const body = await res.json(); if (body && body.error) msg = body.error; } catch (e) { /* no body */ }
        const err = new Error(msg);
        err.status = res.status;
        throw err;
      }
      return await res.blob();
    }
    function closeContractAttachmentView() {
      document.getElementById('contractAttViewModal').classList.add('hidden');
      if (contractAttViewObjectUrl) { URL.revokeObjectURL(contractAttViewObjectUrl); contractAttViewObjectUrl = null; }
      contractAttViewWorkbook = null;
      contractAttViewSheetIdx = 0;
      contractAttViewCurrentExt = '';
    }
    async function openContractAttachmentView(id) {
      const att = ContractDB.attachments.find(a => a.id === id);
      const fileName = att ? att.fileName : 'file';
      document.getElementById('contractAttViewSub').textContent = fileName;
      const container = document.getElementById('contractAttViewContent');
      const printBtn = document.getElementById('contractAttViewPrintBtn');
      container.innerHTML = `<div class="p-8 text-center text-gray-500 text-sm">⏳ Đang tải nội dung file...</div>`;
      printBtn.classList.add('hidden');
      document.getElementById('contractAttViewModal').classList.remove('hidden');

      if (contractAttViewObjectUrl) { URL.revokeObjectURL(contractAttViewObjectUrl); contractAttViewObjectUrl = null; }
      contractAttViewWorkbook = null;
      contractAttViewSheetIdx = 0;

      let blob;
      try {
        blob = await fetchContractAttachmentBlob(id);
      } catch (e) {
        container.innerHTML = `<div class="p-8 text-center text-red-600 text-sm">${escapeHtml(e.message || 'Không thể tải nội dung file.')}</div>`;
        return;
      }

      const ext = contractAttFileExt(fileName);
      contractAttViewCurrentExt = ext;
      try {
        if (ext === 'pdf') {
          const url = contractAttViewObjectUrl = URL.createObjectURL(blob);
          // Không dùng sandbox — đã kiểm chứng khiến Chrome/Edge chặn hẳn việc
          // render PDF từ blob: URI (giống iframe xem PDF ở module Tài liệu).
          container.innerHTML = `<iframe src="${url}#toolbar=0&navpanes=0&scrollbar=0" class="w-full h-[65vh] border-0 rounded bg-white shadow"></iframe>`;
        } else if (['jpg', 'jpeg', 'png', 'gif'].includes(ext)) {
          const url = contractAttViewObjectUrl = URL.createObjectURL(blob);
          container.innerHTML = `<img src="${url}" class="max-h-[65vh] max-w-full object-contain rounded shadow">`;
        } else if (ext === 'docx') {
          const arrayBuffer = await blob.arrayBuffer();
          const result = await mammoth.convertToHtml({ arrayBuffer });
          container.innerHTML = `<div class="contract-doc-preview bg-white shadow rounded p-8 md:p-10 w-full max-w-3xl mx-auto text-sm">${result.value || '<p class="text-gray-400 italic">(Tài liệu không có nội dung văn bản để hiển thị.)</p>'}</div>`;
        } else if (ext === 'xlsx') {
          const arrayBuffer = await blob.arrayBuffer();
          const wb = new ExcelJS.Workbook();
          await wb.xlsx.load(arrayBuffer);
          contractAttViewWorkbook = wb;
          contractAttViewSheetIdx = 0;
          container.innerHTML = renderContractAttXlsxPreview();
        } else {
          container.innerHTML = `<div class="p-8 text-center text-gray-600 space-y-2">
            <p class="font-bold text-base">📄 Định dạng tệp: ${escapeHtml(fileName)}</p>
            <p class="text-xs">Xem trực tiếp áp dụng cho PDF/Ảnh/Word (.docx)/Excel (.xlsx). Dùng nút Tải xuống nếu được cấp quyền.</p>
          </div>`;
        }
        if (canPrintContract() && CONTRACT_ATT_PRINTABLE_EXT.includes(ext)) printBtn.classList.remove('hidden');
      } catch (e) {
        console.error('Lỗi hiển thị file đính kèm:', e);
        container.innerHTML = `<div class="p-8 text-center text-red-600 text-sm">Không thể hiển thị trực tiếp file này${ext ? ` (.${escapeHtml(ext)})` : ''}. Dùng nút Tải xuống nếu được cấp quyền.</div>`;
      }
    }
    function renderContractAttXlsxPreview() {
      const wb = contractAttViewWorkbook;
      const sheets = wb.worksheets;
      if (!sheets.length) return `<div class="p-8 text-center text-gray-500 text-sm">File Excel không có dữ liệu.</div>`;
      const ws = sheets[contractAttViewSheetIdx] || sheets[0];
      const rows = [];
      ws.eachRow({ includeEmpty: true }, row => {
        const cells = [];
        row.eachCell({ includeEmpty: true }, cell => cells.push(xlsxCellToText(cell.value)));
        rows.push(cells);
      });
      const maxCols = rows.reduce((m, r) => Math.max(m, r.length), 0);
      const tabsHtml = sheets.length > 1 ? `<div class="flex gap-1 mb-2 flex-wrap w-full max-w-4xl">${sheets.map((s, i) => `<button ${dc('switchContractAttXlsxSheet', i)} class="text-[11px] font-semibold px-2.5 py-1 rounded ${i === contractAttViewSheetIdx ? 'bg-blue-600 text-white' : 'bg-white border text-gray-600'}">${escapeHtml(s.name)}</button>`).join('')}</div>` : '';
      const tableHtml = (rows.length === 0 || maxCols === 0) ? '<div class="p-6 text-center text-gray-400 text-sm">Sheet trống.</div>' : `
        <div class="bg-white shadow rounded overflow-auto w-full max-w-4xl">
          <table class="border-collapse text-xs w-full">
            ${rows.map((r, ri) => `<tr>${Array.from({ length: maxCols }).map((_, ci) => `<td class="border px-2 py-1 whitespace-nowrap ${ri === 0 ? 'bg-slate-800 text-white font-semibold' : ''}">${escapeHtml(r[ci] != null ? String(r[ci]) : '')}</td>`).join('')}</tr>`).join('')}
          </table>
        </div>`;
      return `<div class="w-full flex flex-col items-center">${tabsHtml}${tableHtml}</div>`;
    }
    // --- In đúng nội dung file đang mở trong Protected Viewer (không phải bản
    // tóm tắt hồ sơ như "🖨️ In" ở menu "⋮ Thao tác") — áp dụng cho mọi loại
    // file đang hỗ trợ xem online: PDF dùng print() của chính iframe trình
    // duyệt đang hiển thị; Ảnh/Word/Excel mở 1 tab trắng chỉ chứa đúng nội
    // dung đó rồi gọi print(), tránh in kèm khung/nút điều khiển của app.
    function printContractAttachmentView() {
      const ext = contractAttViewCurrentExt;
      const container = document.getElementById('contractAttViewContent');
      if (ext === 'pdf') {
        const iframe = container.querySelector('iframe');
        if (!iframe) return showToast('Chưa tải xong nội dung để in.', 'warning');
        try { iframe.contentWindow.focus(); iframe.contentWindow.print(); }
        catch (e) { showToast('Không thể in trực tiếp file này — dùng nút Tải xuống.', 'warning'); }
        return;
      }
      if (['jpg', 'jpeg', 'png', 'gif'].includes(ext)) {
        const img = container.querySelector('img');
        if (!img) return showToast('Chưa tải xong nội dung để in.', 'warning');
        const w = window.open('', '_blank');
        if (!w) return showToast('Trình duyệt đã chặn cửa sổ in — vui lòng cho phép pop-up.', 'warning');
        w.document.write(`<!DOCTYPE html><html><head><title>In ảnh</title><style>body{margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh;}img{max-width:100%;max-height:100vh;}</style></head><body><img src="${img.src}"></body></html>`);
        w.document.close();
        setTimeout(() => { w.focus(); w.print(); }, 300);
        return;
      }
      if (ext === 'docx') {
        const doc = container.querySelector('.contract-doc-preview');
        if (!doc) return showToast('Chưa tải xong nội dung để in.', 'warning');
        const w = window.open('', '_blank');
        if (!w) return showToast('Trình duyệt đã chặn cửa sổ in — vui lòng cho phép pop-up.', 'warning');
        w.document.write(`<!DOCTYPE html><html><head><title>In tài liệu</title><style>
          body{font-family:"Times New Roman",serif;padding:24px;color:#111;}
          table{border-collapse:collapse;} td,th{border:1px solid #999;padding:4px 6px;}
          h1,h2,h3{margin-top:0;}
        </style></head><body>${doc.innerHTML}</body></html>`);
        w.document.close();
        setTimeout(() => { w.focus(); w.print(); }, 300);
        return;
      }
      if (ext === 'xlsx') {
        const table = container.querySelector('table');
        if (!table) return showToast('Chưa tải xong nội dung để in.', 'warning');
        const w = window.open('', '_blank');
        if (!w) return showToast('Trình duyệt đã chặn cửa sổ in — vui lòng cho phép pop-up.', 'warning');
        w.document.write(`<!DOCTYPE html><html><head><title>In bảng tính</title><style>
          body{font-family:Arial,Helvetica,sans-serif;padding:24px;}
          table{border-collapse:collapse;font-size:12px;} td,th{border:1px solid #999;padding:3px 6px;white-space:nowrap;}
        </style></head><body>${table.outerHTML}</body></html>`);
        w.document.close();
        setTimeout(() => { w.focus(); w.print(); }, 300);
        return;
      }
      showToast('Định dạng tệp này chưa hỗ trợ in trực tiếp — dùng nút Tải xuống.', 'warning');
    }
    function switchContractAttXlsxSheet(idx) {
      contractAttViewSheetIdx = Number(idx);
      document.getElementById('contractAttViewContent').innerHTML = renderContractAttXlsxPreview();
    }
    // "⬇ Tải" ngay trong cột Thao tác của bảng Bảo lãnh/Hợp đồng (phản hồi
    // người dùng: trước đây phải bấm "Xem" rồi mới thấy icon tải nhỏ cạnh từng
    // file, dễ bị bỏ qua). 1 file → tải thẳng; nhiều file → bật ngay popup
    // "Chọn file" (Xem/Tải/In riêng từng file), không bắt mở cả hồ sơ ra nữa.
    function triggerAttachmentDirectDownload(att) {
      const a = document.createElement('a');
      a.href = `/api/contracts/attachments/${att.id}/download`;
      a.download = att.fileName || '';
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
    function downloadGuaranteeAttachment(id) {
      const atts = ContractDB.attachments.filter(a => a.recordType === 'GUARANTEE' && a.recordId === id);
      if (atts.length === 0) return showToast('Bảo lãnh này chưa có file đính kèm.', 'warning');
      if (atts.length === 1) return triggerAttachmentDirectDownload(atts[0]);
      openAttachmentPicker('GUARANTEE', id);
    }
    function downloadContractAttachment(id) {
      const atts = ContractDB.attachments.filter(a => a.recordType === 'CONTRACT' && a.recordId === id);
      if (atts.length === 0) return showToast('Hợp đồng này chưa có file đính kèm.', 'warning');
      if (atts.length === 1) return triggerAttachmentDirectDownload(atts[0]);
      openAttachmentPicker('CONTRACT', id);
    }
    // --- Popup "Chọn file" khi 1 hồ sơ (Hợp đồng/Bảo lãnh) có từ 2 file đính
    // kèm trở lên — mỗi file có sẵn 3 thao tác riêng: Xem/Tải/In. ---
    function openAttachmentPicker(recordType, recordId) {
      const atts = ContractDB.attachments.filter(a => a.recordType === recordType && a.recordId === recordId);
      document.getElementById('attachmentPickerContent').innerHTML = atts.length
        ? atts.map(a => `
          <div class="flex items-center gap-2 bg-gray-50 border rounded-lg px-2.5 py-2">
            <span class="flex-1 min-w-0 text-[12px] font-medium text-gray-700 truncate" title="${escapeJsAttr(a.fileName)}">${escapeHtml(a.fileName)}</span>
            <button ${dc('openContractAttachmentViewFromPicker', a.id)} class="text-[12px] font-bold text-blue-700 whitespace-nowrap cursor-pointer hover:underline">👁 Xem</button>
            ${canDownloadContractAttachment() ? `<a href="/api/contracts/attachments/${a.id}/download" class="text-[12px] font-bold text-emerald-700 whitespace-nowrap cursor-pointer hover:underline">⬇ Tải</a>` : ''}
            ${canPrintContract() ? `<button ${dc('printContractAttachmentFromPicker', a.id)} class="text-[12px] font-bold text-indigo-700 whitespace-nowrap cursor-pointer hover:underline">🖨️ In</button>` : ''}
          </div>`).join('')
        : '<div class="text-xs text-gray-400 italic text-center p-3">Chưa có file đính kèm.</div>';
      document.getElementById('attachmentPickerModal').classList.remove('hidden');
    }
    function closeAttachmentPicker() { document.getElementById('attachmentPickerModal').classList.add('hidden'); }
    function openContractAttachmentViewFromPicker(id) { closeAttachmentPicker(); openContractAttachmentView(id); }
    async function printSingleContractAttachment(id) { await openContractAttachmentView(id); printContractAttachmentView(); }
    function printContractAttachmentFromPicker(id) { closeAttachmentPicker(); printSingleContractAttachment(id); }
    async function uploadContractAttachmentFiles(recordType, recordId, inputEl, group) {
      if (!inputEl || !inputEl.files || inputEl.files.length === 0) return;
      const fd = new FormData();
      fd.append('recordType', recordType);
      fd.append('recordId', recordId);
      fd.append('attachmentGroup', group);
      Array.from(inputEl.files).forEach(f => fd.append('files', f));
      await apiFetch('/api/contracts/attachments', { method: 'POST', body: fd });
    }

    // --- Render: Hợp đồng (card list, mở rộng xem Phụ lục + cây Bảo lãnh) ---
    function renderContractList() {
      const container = document.getElementById('contractListContainer');
      if (!container) return;
      if (ContractDB.contracts.length === 0) {
        container.innerHTML = `<div class="text-center text-gray-500 text-sm p-6 border rounded bg-gray-50">Chưa có hợp đồng nào — bấm "+ Thêm hợp đồng" để bắt đầu.</div>`;
        renderPaginationBar('contractListPaginationBox', 'contractList', 0, 'renderContractList', { itemLabel: 'hợp đồng', pageSizeOptions: [10, 20, 50, 100] });
        return;
      }
      const statusFilter = document.getElementById('contractFilterStatus').value;
      const search = document.getElementById('contractFilterSearch').value.trim().toLowerCase();
      let filtered = ContractDB.contracts;
      // "⇄ Có Phụ lục/Bảo lãnh đã thay thế" — Hợp đồng KHÔNG có trạng thái
      // REPLACED thật (không có cơ chế "⇄ Thay thế" cho Hợp đồng), nên lọc
      // khác hẳn 5 lựa chọn còn lại: quét cả cây Phụ lục + Bảo lãnh (mọi cấp,
      // kể cả bảo lãnh con) bên trong từng Hợp đồng, hợp đồng nào có ít nhất
      // 1 phần tử đang "Đã thay thế" mới hiện ra.
      if (statusFilter === 'REPLACED_TREE') filtered = filtered.filter(c => contractHasReplacedInTree(c.id));
      else if (statusFilter) filtered = filtered.filter(c => c.status === statusFilter);
      if (search) filtered = filtered.filter(c => `${c.code} ${c.name} ${c.counterparty || ''} ${c.originalCode || ''}`.toLowerCase().includes(search) || contractTreeOriginalCodeMatches(c.id, search));

      if (filtered.length === 0) {
        container.innerHTML = `<div class="text-center text-gray-500 text-sm p-6 border rounded bg-gray-50">Không tìm thấy hợp đồng nào khớp bộ lọc.</div>`;
        renderPaginationBar('contractListPaginationBox', 'contractList', 0, 'renderContractList', { itemLabel: 'hợp đồng', pageSizeOptions: [10, 20, 50, 100] });
        return;
      }
      const pageItems = paginateSlice('contractList', filtered, 10);
      // Lọc theo "Đã thay thế" thì tự mở rộng luôn hợp đồng khớp — thấy ngay
      // đúng Phụ lục/Bảo lãnh nào đang "Đã thay thế" nằm ở đâu, không bắt bấm
      // "Chi tiết" thêm 1 lần nữa mới tìm ra.
      if (statusFilter === 'REPLACED_TREE') pageItems.forEach(c => contractExpandedIds.add(c.id));
      // Tìm kiếm khớp qua "Mã gốc" của Phụ lục/Bảo lãnh bên trong (không
      // khớp trực tiếp ở chính Hợp đồng) thì cũng tự mở rộng, cùng lý do.
      if (search) pageItems.forEach(c => {
        const selfMatch = `${c.code} ${c.name} ${c.counterparty || ''} ${c.originalCode || ''}`.toLowerCase().includes(search);
        if (!selfMatch) contractExpandedIds.add(c.id);
      });
      container.innerHTML = pageItems.map(c => {
        const expanded = contractExpandedIds.has(c.id);
        // Gọn cột/hàng Thao tác (phản hồi người dùng: hàng nút trước đây quá
        // dài) — gộp HẾT các hành động xử lý hồ sơ vào 1 menu "⋮" thả xuống,
        // dùng chung cơ chế renderRowActionsMenu/toggleRowMenu đã có sẵn cho
        // module Tài liệu/Ngân sách. "▸ Chi tiết/▾ Thu gọn" giữ riêng vì đây
        // là mở/đóng khung bên dưới, không phải 1 thao tác xử lý hồ sơ.
        const menuId = `rowMenu_contract_${c.id}`;
        const canDecideContract = c.status === 'PENDING' && canApproveContractItem(c);
        const menuItems = [
          canDecideContract ? `<button ${dc('approveContractFromMenu', c.id)} class="block w-full text-left px-3 py-2 text-xs text-success-700 hover:bg-gray-100">✓ Duyệt</button>` : '',
          canDecideContract ? `<button ${dc('rejectContractFromMenu', c.id)} class="block w-full text-left px-3 py-2 text-xs text-danger-600 hover:bg-gray-100">✕ Từ chối</button>` : '',
          (c.status === 'APPROVED' && canTerminateContract()) ? `<button ${dc('terminateContractFromMenu', c.id)} class="block w-full text-left px-3 py-2 text-xs text-slate-600 hover:bg-gray-100">🔒 Thanh lý</button>` : '',
          (canWriteContract() && canEditContractRecord(c.status)) ? `<button ${dc('openEditContractModalFromMenu', c.id)} class="block w-full text-left px-3 py-2 text-xs text-blue-700 hover:bg-gray-100">✎ Sửa</button>` : '',
          canDownloadContractAttachment() ? `<button ${dc('downloadContractAttachmentFromMenu', c.id)} class="block w-full text-left px-3 py-2 text-xs text-emerald-700 hover:bg-gray-100">⬇ Tải</button>` : '',
          canPrintContract() ? `<button ${dc('printContractFromMenu', 'contract', c.id)} class="block w-full text-left px-3 py-2 text-xs text-indigo-700 hover:bg-gray-100">🖨️ In</button>` : '',
          `<button ${dc('openCtrHistoryModalFromMenu', 'CONTRACT', c.id)} class="block w-full text-left px-3 py-2 text-xs text-slate-600 hover:bg-gray-100">🕘 Lịch sử thay đổi</button>`,
          currentUser.perms.admin ? `<button ${dc('deleteContractFromMenu', c.id)} class="block w-full text-left px-3 py-2 text-xs text-danger-700 hover:bg-danger-50">🗑️ Xóa</button>` : ''
        ];
        return `
          <div class="bg-white border rounded-xl p-4 shadow-sm">
            <div class="flex flex-wrap justify-between items-start gap-2">
              <div>
                <div class="font-mono text-[11px] text-gray-400">${escapeHtml(c.code)}</div>
                <div class="font-bold text-gray-800">${escapeHtml(c.name)} ${contractStatusBadge(c.status)}</div>
                <div class="text-xs text-gray-500 mt-1">${escapeHtml(companyNameById(c.companyId))} · ${escapeHtml(c.deptName)}${c.counterparty ? ' · Đối tác: ' + escapeHtml(c.counterparty) : ''}${c.contractDate ? ' · Ký ngày ' + escapeHtml(fmtDateVN(c.contractDate)) : ''}${c.expiryDate ? ' · Hết hạn ' + escapeHtml(fmtDateVN(c.expiryDate)) : ''}${c.value ? ' · ' + formatMoney(c.value) : ''}${c.originalCode ? ' · Mã gốc: ' + escapeHtml(c.originalCode) : ''}</div>
                ${c.relatedDepts && c.relatedDepts.length ? `<div class="text-[11px] text-indigo-600 mt-0.5">🔗 Đơn vị liên quan: ${escapeHtml(relatedDeptsDisplayLabel(c.relatedDepts))}</div>` : ''}
                ${c.status === 'REJECTED' && c.rejectReason ? `<div class="text-xs text-red-600 mt-1">Lý do từ chối: ${escapeHtml(c.rejectReason)}</div>` : ''}
                ${c.status === 'TERMINATED' ? `<div class="text-xs text-slate-600 mt-1">Đã thanh lý bởi ${escapeHtml(c.terminatedBy || '')} lúc ${escapeHtml(c.terminatedAt || '')}${c.terminateNote ? ' — ' + escapeHtml(c.terminateNote) : ''}</div>` : ''}
                ${renderPendingEditNote(c)}
              </div>
              <div class="flex gap-1.5 items-center shrink-0">
                <button ${dc('toggleContractExpand', c.id)} class="text-xs font-semibold text-gray-600 hover:underline px-2 py-1 whitespace-nowrap">${expanded ? '▾ Thu gọn' : '▸ Chi tiết'}</button>
                ${renderRowActionsMenu(menuId, menuItems)}
              </div>
            </div>
            ${expanded ? renderContractDetail(c) : ''}
          </div>`;
      }).join('');
      renderPaginationBar('contractListPaginationBox', 'contractList', filtered.length, 'renderContractList', { itemLabel: 'hợp đồng', pageSizeOptions: [10, 20, 50, 100] });
    }
    function toggleContractExpand(id) {
      id = Number(id);
      if (contractExpandedIds.has(id)) contractExpandedIds.delete(id); else contractExpandedIds.add(id);
      renderContractList();
    }
    function renderContractDetail(contract) {
      const addendums = ContractDB.addendums.filter(a => a.contractId === contract.id);
      const rootGuarantees = ContractDB.guarantees.filter(g => g.contractId === contract.id && !g.parentGuaranteeId);
      const addendumRootGuarantees = addId => ContractDB.guarantees.filter(g => g.addendumId === addId && !g.parentGuaranteeId);
      return `
        <div class="mt-3 pl-4 border-l-2 border-gray-200 space-y-4">
          <div>${renderAttachmentList('CONTRACT', contract.id)}</div>
          <div>
            <div class="flex justify-between items-center mb-1">
              <h4 class="font-bold text-gray-700 text-xs">📎 Phụ lục hợp đồng (${addendums.length})</h4>
              ${canWriteContract() && contract.status !== 'TERMINATED' ? `<button ${dc('openAddendumModal', contract.id)} class="text-[11px] font-semibold text-blue-600 hover:underline">+ Thêm phụ lục</button>` : ''}
            </div>
            ${addendums.length === 0 ? '<div class="text-xs text-gray-400 italic">Chưa có phụ lục.</div>' : addendums.map(a => {
              const replacedByAddendum = ContractDB.addendums.find(x => x.replacesAddendumId === a.id && x.status !== 'REJECTED');
              return `
              <div class="bg-gray-50 border rounded p-2.5 mb-2">
                <div class="flex justify-between items-start gap-2">
                  <div>
                    <div class="font-mono text-[10px] text-gray-400">${escapeHtml(a.code)}</div>
                    <div class="text-sm font-semibold">${escapeHtml(a.name)} ${contractStatusBadge(a.status)}</div>
                    ${a.addendumDate || a.expiryDate || a.originalCode ? `<div class="text-[11px] text-gray-500">${a.addendumDate ? 'Ký ngày ' + escapeHtml(fmtDateVN(a.addendumDate)) : ''}${a.addendumDate && a.expiryDate ? ' · ' : ''}${a.expiryDate ? 'Hết hạn ' + escapeHtml(fmtDateVN(a.expiryDate)) : ''}${a.originalCode ? ((a.addendumDate || a.expiryDate) ? ' · ' : '') + 'Mã gốc: ' + escapeHtml(a.originalCode) : ''}</div>` : ''}
                    ${renderReplaceNote(a.replacesAddendumId, ContractDB.addendums)}
                    ${replacedByAddendum ? `<div class="text-[11px] text-gray-500">↳ Đã có phụ lục thay thế: ${escapeHtml(replacedByAddendum.code)}</div>` : ''}
                    ${a.relatedDepts && a.relatedDepts.length ? `<div class="text-[11px] text-indigo-600">🔗 Đơn vị liên quan: ${escapeHtml(relatedDeptsDisplayLabel(a.relatedDepts))}</div>` : ''}
                    ${a.status === 'REJECTED' && a.rejectReason ? `<div class="text-[11px] text-red-600">Lý do: ${escapeHtml(a.rejectReason)}</div>` : ''}
                    ${renderPendingEditNote(a)}
                  </div>
                  <div class="flex gap-1">
                    ${a.status === 'PENDING' && canApproveContractItem(a) ? `<button ${dc('approveAddendum', a.id)} class="text-[11px] font-bold text-white bg-green-600 hover:bg-green-700 px-2 py-0.5 rounded">✓</button><button ${dc('rejectAddendum', a.id)} class="text-[11px] font-bold text-white bg-red-600 hover:bg-red-700 px-2 py-0.5 rounded">✕</button>` : ''}
                    ${canWriteContract() && a.status === 'APPROVED' && !replacedByAddendum ? `<button ${dc('openAddendumModal', contract.id, a.id)} class="text-[11px] font-semibold text-indigo-600 hover:underline">⇄ Thay thế</button>` : ''}
                    ${canWriteContract() && canEditContractRecord(a.status) ? `<button ${dc('openEditAddendumModalFromMenu', a.id)} class="text-[11px] font-semibold text-blue-600 hover:underline">✎ Sửa</button>` : ''}
                    <button ${dc('openCtrHistoryModalFromMenu', 'ADDENDUM', a.id)} class="text-[11px] font-semibold text-slate-500 hover:underline">🕘 Lịch sử</button>
                    ${currentUser.perms.admin ? `<button ${dc('deleteAddendum', a.id)} class="text-[11px] font-semibold text-red-700 border border-red-300 hover:bg-red-50 px-2 py-0.5 rounded">🗑 Xóa</button>` : ''}
                  </div>
                </div>
                ${renderAttachmentList('ADDENDUM', a.id)}
                <div class="mt-1.5 flex justify-between items-center">
                  <span class="text-[10px] text-gray-400">Bảo lãnh gắn phụ lục này: ${addendumRootGuarantees(a.id).length}</span>
                  ${canWriteContract() && a.status !== 'TERMINATED' ? `<button ${dc('openGuaranteeModal', 'addendum', a.id)} class="text-[11px] font-semibold text-blue-600 hover:underline">+ Thêm bảo lãnh</button>` : ''}
                </div>
                ${addendumRootGuarantees(a.id).map(g => renderGuaranteeNode(g, 1)).join('')}
              </div>`;
            }).join('')}
          </div>
          <div>
            <div class="flex justify-between items-center mb-1">
              <h4 class="font-bold text-gray-700 text-xs">🛡️ Bảo lãnh phát hành gắn thẳng Hợp đồng (${rootGuarantees.length})</h4>
              ${canWriteContract() && contract.status !== 'TERMINATED' ? `<button ${dc('openGuaranteeModal', 'contract', contract.id)} class="text-[11px] font-semibold text-blue-600 hover:underline">+ Thêm bảo lãnh</button>` : ''}
            </div>
            ${rootGuarantees.length === 0 ? '<div class="text-xs text-gray-400 italic">Chưa có bảo lãnh.</div>' : rootGuarantees.map(g => renderGuaranteeNode(g, 0)).join('')}
          </div>
        </div>`;
    }
    function renderGuaranteeNode(g, depth) {
      const children = ContractDB.guarantees.filter(x => x.parentGuaranteeId === g.id);
      const replacedBy = ContractDB.guarantees.find(x => x.replacesGuaranteeId === g.id && x.status !== 'REJECTED');
      const canDecide = g.status === 'PENDING' && canApproveContractItem(g);
      const termLabel = g.hasTerm ? `${escapeHtml(fmtDateVN(g.effectiveDate))} → ${escapeHtml(fmtDateVN(g.expiryDate))}` : `Hiệu lực từ ${escapeHtml(fmtDateVN(g.effectiveDate))} — Vô thời hạn`;
      return `
        <div class="border rounded p-2.5 mb-1.5 bg-white" style="margin-left:${depth * 16}px">
          <div class="flex justify-between items-start gap-2">
            <div>
              <div class="font-mono text-[10px] text-gray-400">${escapeHtml(g.code)}</div>
              <div class="text-sm font-semibold">${escapeHtml(g.name)} ${contractStatusBadge(g.status)}</div>
              <div class="text-[11px] text-gray-500">${g.issuer ? escapeHtml(g.issuer) + ' · ' : ''}${g.value ? formatMoney(g.value) + ' · ' : ''}${termLabel}${g.originalCode ? ' · Mã gốc: ' + escapeHtml(g.originalCode) : ''}</div>
              ${renderReplaceNote(g.replacesGuaranteeId, ContractDB.guarantees)}
              ${replacedBy ? `<div class="text-[11px] text-gray-500">↳ Đã có bảo lãnh thay thế: ${escapeHtml(replacedBy.code)}</div>` : ''}
              ${g.status === 'REJECTED' && g.rejectReason ? `<div class="text-[11px] text-red-600">Lý do: ${escapeHtml(g.rejectReason)}</div>` : ''}
              ${g.relatedDepts && g.relatedDepts.length ? `<div class="text-[11px] text-indigo-600">🔗 Đơn vị liên quan: ${escapeHtml(relatedDeptsDisplayLabel(g.relatedDepts))}</div>` : ''}
              ${renderPendingEditNote(g)}
            </div>
            <div class="flex gap-1 flex-wrap justify-end">
              ${canDecide ? `<button ${dc('approveGuarantee', g.id)} class="text-[11px] font-bold text-white bg-green-600 hover:bg-green-700 px-2 py-0.5 rounded">✓ Duyệt</button><button ${dc('rejectGuarantee', g.id)} class="text-[11px] font-bold text-white bg-red-600 hover:bg-red-700 px-2 py-0.5 rounded">✕ Từ chối</button>` : ''}
              ${canWriteContract() && canEditContractRecord(g.status) ? `<button ${dc('openGuaranteeModal', 'child', g.id)} class="text-[11px] font-semibold text-blue-600 hover:underline">+ Con</button>` : ''}
              ${canWriteContract() && g.status === 'APPROVED' && !replacedBy ? `<button ${dc('openGuaranteeModal', 'replace', g.id)} class="text-[11px] font-semibold text-indigo-600 hover:underline">⇄ Thay thế</button>` : ''}
              ${canWriteContract() && canEditContractRecord(g.status) ? `<button ${dc('openEditGuaranteeModalFromMenu', g.id)} class="text-[11px] font-semibold text-blue-600 hover:underline">✎ Sửa</button>` : ''}
              ${canTerminateContract() && g.status === 'APPROVED' ? `<button ${dc('deactivateGuarantee', g.id)} class="text-[11px] font-semibold text-purple-700 hover:underline">⏹ Hết hiệu lực</button>` : ''}
              ${canTerminateContract() && g.status === 'APPROVED' ? `<button ${dc('endGuaranteeObligation', g.id)} class="text-[11px] font-semibold text-rose-700 hover:underline">🛑 Chấm dứt nghĩa vụ</button>` : ''}
              <button ${dc('openCtrHistoryModalFromMenu', 'GUARANTEE', g.id)} class="text-[11px] font-semibold text-slate-500 hover:underline">🕘 Lịch sử</button>
              ${currentUser.perms.admin ? `<button ${dc('deleteGuarantee', g.id)} class="text-[11px] font-semibold text-red-700 border border-red-300 hover:bg-red-50 px-2 py-0.5 rounded">🗑 Xóa</button>` : ''}
            </div>
          </div>
          ${renderAttachmentList('GUARANTEE', g.id)}
          ${children.map(ch => renderGuaranteeNode(ch, depth + 1)).join('')}
        </div>`;
    }

    // --- Render: Bảo lãnh phát hành (danh sách phẳng, tham chiếu ngược) ---
    function guaranteeParentRefLabel(g) {
      if (g.contractId) { const c = ContractDB.contracts.find(x => x.id === g.contractId); return c ? `HĐ: ${c.code}` : '—'; }
      if (g.addendumId) { const a = ContractDB.addendums.find(x => x.id === g.addendumId); return a ? `PL: ${a.code}` : '—'; }
      // Bảo lãnh con không tự lưu contractId/addendumId riêng — leo ngược lên
      // bảo lãnh cha để tìm đúng Hợp đồng/Phụ lục mà cả cây đang gắn vào.
      if (g.parentGuaranteeId) { const pg = ContractDB.guarantees.find(x => x.id === g.parentGuaranteeId); if (pg) return guaranteeParentRefLabel(pg); }
      return '—';
    }
    function toggleGuaranteeExpand(id) {
      id = Number(id);
      if (guaranteeExpandedIds.has(id)) guaranteeExpandedIds.delete(id); else guaranteeExpandedIds.add(id);
      renderGuaranteeFlatList();
    }
    function guaranteeChildrenOf(id) { return ContractDB.guarantees.filter(x => x.parentGuaranteeId === id); }
    function guaranteeMatchesFilterText(g, statusFilter, search) {
      if (statusFilter && g.status !== statusFilter) return false;
      if (search && !`${g.code} ${g.name} ${g.issuer || ''} ${g.originalCode || ''}`.toLowerCase().includes(search)) return false;
      return true;
    }
    // Có lọc đang bật (trạng thái/tìm kiếm) → 1 bảo lãnh cha vẫn phải hiện ra
    // nếu bản thân nó không khớp nhưng có bảo lãnh con (ở bất kỳ cấp nào) khớp,
    // và tự mở rộng luôn để thấy ngay dòng khớp bên dưới — không bắt người
    // dùng phải tự bấm mở từng cấp mới tìm ra.
    function guaranteeSubtreeHasMatch(g, statusFilter, search, autoExpandIds) {
      const children = guaranteeChildrenOf(g.id);
      let childMatched = false;
      children.forEach(ch => { if (guaranteeSubtreeHasMatch(ch, statusFilter, search, autoExpandIds)) childMatched = true; });
      if (childMatched) autoExpandIds.add(g.id);
      return guaranteeMatchesFilterText(g, statusFilter, search) || childMatched;
    }
    function renderGuaranteeNodeRow(g, depth, autoExpandIds) {
      const children = guaranteeChildrenOf(g.id);
      const expanded = guaranteeExpandedIds.has(g.id) || autoExpandIds.has(g.id);
      const canDecide = g.status === 'PENDING' && canApproveContractItem(g);
      // Gọn cột Thao tác (phản hồi người dùng: trước đây quá nhiều nút sát
      // nhau, tràn ngang trên điện thoại) — gộp HẾT vào 1 menu "⋮" thả xuống,
      // dùng chung cơ chế renderRowActionsMenu/toggleRowMenu như bảng Hợp đồng.
      const menuId = `rowMenu_guarantee_${g.id}`;
      const menuItems = [
        canDecide ? `<button ${dc('approveGuaranteeFromMenu', g.id)} class="block w-full text-left px-3 py-2 text-xs text-success-700 hover:bg-gray-100">✓ Duyệt</button>` : '',
        canDecide ? `<button ${dc('rejectGuaranteeFromMenu', g.id)} class="block w-full text-left px-3 py-2 text-xs text-danger-600 hover:bg-gray-100">✕ Từ chối</button>` : '',
        `<button ${dc('openGuaranteeViewModalFromMenu', g.id)} class="block w-full text-left px-3 py-2 text-xs text-blue-700 hover:bg-gray-100">👁 Xem</button>`,
        (canWriteContract() && canEditContractRecord(g.status)) ? `<button ${dc('openEditGuaranteeModalFromMenu', g.id)} class="block w-full text-left px-3 py-2 text-xs text-blue-700 hover:bg-gray-100">✎ Sửa</button>` : '',
        (canTerminateContract() && g.status === 'APPROVED') ? `<button ${dc('deactivateGuaranteeFromMenu', g.id)} class="block w-full text-left px-3 py-2 text-xs text-purple-700 hover:bg-gray-100">⏹ Hết hiệu lực</button>` : '',
        (canTerminateContract() && g.status === 'APPROVED') ? `<button ${dc('endGuaranteeObligationFromMenu', g.id)} class="block w-full text-left px-3 py-2 text-xs text-rose-700 hover:bg-gray-100">🛑 Chấm dứt nghĩa vụ bảo lãnh</button>` : '',
        canDownloadContractAttachment() ? `<button ${dc('downloadGuaranteeAttachmentFromMenu', g.id)} class="block w-full text-left px-3 py-2 text-xs text-emerald-700 hover:bg-gray-100">⬇ Tải</button>` : '',
        canPrintContract() ? `<button ${dc('printContractFromMenu', 'guarantee', g.id)} class="block w-full text-left px-3 py-2 text-xs text-indigo-700 hover:bg-gray-100">🖨️ In</button>` : '',
        `<button ${dc('openCtrHistoryModalFromMenu', 'GUARANTEE', g.id)} class="block w-full text-left px-3 py-2 text-xs text-slate-600 hover:bg-gray-100">🕘 Lịch sử thay đổi</button>`,
        currentUser.perms.admin ? `<button ${dc('deleteGuaranteeFromMenu', g.id)} class="block w-full text-left px-3 py-2 text-xs text-danger-700 hover:bg-danger-50">🗑️ Xóa</button>` : ''
      ];
      const indent = depth * 18;
      const caretOrConnector = children.length
        ? `<button ${dc('toggleGuaranteeExpand', g.id)} class="text-[10px] font-bold text-gray-500 bg-gray-100 border rounded w-4 h-4 inline-flex items-center justify-center shrink-0">${expanded ? '▾' : '▸'}</button>`
        : (depth > 0 ? '<span class="text-gray-300 text-[11px] w-4 inline-block text-center shrink-0">↳</span>' : '<span class="w-4 inline-block shrink-0"></span>');
      const row = `<tr class="hover:bg-gray-50 ${depth > 0 ? 'bg-gray-50/70' : ''}">
          <td class="border p-2 font-mono text-[11px]"><div class="flex items-center gap-1.5" style="padding-left:${indent}px">${caretOrConnector}<span>${escapeHtml(g.code)}</span></div></td>
          <td class="border p-2">${escapeHtml(g.name)}${g.originalCode ? `<div class="text-[10px] text-gray-400">Mã gốc: ${escapeHtml(g.originalCode)}</div>` : ''}${renderReplaceNote(g.replacesGuaranteeId, ContractDB.guarantees)}${renderPendingEditNote(g)}</td>
          <td class="border p-2 text-[11px]">${escapeHtml(guaranteeParentRefLabel(g))}${children.length ? ` <span class="text-gray-400">(${children.length} con)</span>` : ''}</td>
          <td class="border p-2">${escapeHtml(g.issuer || '—')}</td>
          <td class="border p-2 text-right">${g.value ? formatMoney(g.value) : '—'}</td>
          <td class="border p-2 text-center text-[11px]">${g.hasTerm ? escapeHtml(fmtDateVN(g.expiryDate)) : escapeHtml(fmtDateVN(g.effectiveDate)) + ' → ∞'}</td>
          <td class="border p-2 text-center">${contractStatusBadge(g.status)}</td>
          <td class="border p-2 text-center"><div class="inline-flex items-center justify-center">${renderRowActionsMenu(menuId, menuItems)}</div></td>
        </tr>`;
      const childRows = expanded ? children.map(ch => renderGuaranteeNodeRow(ch, depth + 1, autoExpandIds)).join('') : '';
      return row + childRows;
    }
    function renderGuaranteeFlatList() {
      const statusEl = document.getElementById('guaranteeFilterStatus');
      const searchEl = document.getElementById('guaranteeFilterSearch');
      if (!statusEl) return;
      const statusFilter = statusEl.value;
      const search = searchEl.value.trim().toLowerCase();
      const hasFilter = !!(statusFilter || search);
      const roots = ContractDB.guarantees.filter(g => !g.parentGuaranteeId);
      const autoExpandIds = new Set();
      const visibleRoots = hasFilter
        ? roots.filter(r => guaranteeSubtreeHasMatch(r, statusFilter, search, autoExpandIds))
        : roots;
      const pageRoots = paginateSlice('guaranteeList', visibleRoots, 10);
      document.getElementById('guaranteeFlatTableBody').innerHTML = pageRoots.length
        ? pageRoots.map(g => renderGuaranteeNodeRow(g, 0, autoExpandIds)).join('')
        : '<tr><td colspan="8" class="text-center p-4 text-gray-500">Chưa có bảo lãnh nào.</td></tr>';
      renderPaginationBar('guaranteeListPaginationBox', 'guaranteeList', visibleRoots.length, 'renderGuaranteeFlatList', { itemLabel: 'bảo lãnh', pageSizeOptions: [10, 20, 50, 100] });
    }

    // --- Công ty/Phòng theo phạm vi quyền người tạo (mirror uploadAll/uploadDepts) ---
    function contractAllowedCompanies() {
      if (ContractDB.createScope.companyIds === null) return ContractDB.companies;
      return ContractDB.companies.filter(c => ContractDB.createScope.companyIds.includes(c.id));
    }
    function contractAllowedDepts() {
      if (ContractDB.createScope.deptNames === null) return ContractDB.depts;
      return ContractDB.depts.filter(d => ContractDB.createScope.deptNames.includes(d.name));
    }
    function renderContractCompanyDeptFields() {
      const companies = contractAllowedCompanies();
      const depts = contractAllowedDepts();
      const companyWrap = document.getElementById('contractCompanyFieldWrap');
      const deptWrap = document.getElementById('contractDeptFieldWrap');
      if (companies.length === 1) {
        companyWrap.innerHTML = `<input type="text" readonly class="w-full border p-2 rounded text-sm bg-gray-100" value="${escapeJsAttr(companies[0].name)}"><input type="hidden" id="contractCompanyId" value="${companies[0].id}">`;
      } else {
        companyWrap.innerHTML = `<select id="contractCompanyId" class="w-full border p-2 rounded text-sm bg-white"><option value="">-- Chọn Công ty --</option>${companies.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('')}</select>`;
      }
      if (depts.length === 1) {
        deptWrap.innerHTML = `<input type="text" readonly class="w-full border p-2 rounded text-sm bg-gray-100" value="${escapeJsAttr(depts[0].name)}"><input type="hidden" id="contractDeptName" value="${escapeJsAttr(depts[0].name)}">`;
      } else {
        deptWrap.innerHTML = `<select id="contractDeptName" class="w-full border p-2 rounded text-sm bg-white"><option value="">-- Chọn Phòng --</option>${depts.map(d => `<option value="${escapeHtml(d.name)}">${escapeHtml(d.name)}</option>`).join('')}</select>`;
      }
    }

    // --- Modal: Hợp đồng ---
    function openContractModal() {
      if (contractAllowedCompanies().length === 0 || contractAllowedDepts().length === 0) {
        showToast('Bạn chưa được phân quyền Công ty/Phòng nào để tạo hợp đồng — liên hệ Quản trị viên.', 'warning');
        return;
      }
      document.getElementById('editContractId').value = '';
      document.getElementById('contractModalTitle').textContent = '📄 Thêm Hợp đồng';
      document.getElementById('contractEditNotice').classList.add('hidden');
      document.getElementById('contractFilesWrap').classList.remove('hidden');
      document.getElementById('contractSaveBtn').textContent = 'Gửi duyệt';
      document.getElementById('contractName').value = '';
      document.getElementById('contractCounterparty').value = '';
      document.getElementById('contractOriginalCode').value = '';
      document.getElementById('contractDate').value = '';
      document.getElementById('contractExpiryDate').value = '';
      document.getElementById('contractValue').value = '';
      document.getElementById('contractNote').value = '';
      document.getElementById('contractFilesMain').value = '';
      document.getElementById('contractFilesProposal').value = '';
      renderContractCompanyDeptFields();
      resetRelatedDeptsState('contract');
      document.getElementById('contractModal').classList.remove('hidden');
    }
    // "✎ Sửa" — Công ty/Phòng giữ nguyên (khoá, không cho đổi vì đã gắn cứng
    // vào mã hợp đồng), file đính kèm cũng khoá (dùng "⇄ Thay thế" nếu cần).
    function openEditContractModal(id) {
      const c = ContractDB.contracts.find(x => x.id === Number(id));
      if (!c) return;
      document.getElementById('editContractId').value = c.id;
      document.getElementById('contractModalTitle').textContent = `✎ Sửa Hợp đồng [${c.code}]`;
      document.getElementById('contractEditNotice').classList.remove('hidden');
      document.getElementById('contractFilesWrap').classList.add('hidden');
      document.getElementById('contractSaveBtn').textContent = '💾 Lưu thay đổi';
      document.getElementById('contractName').value = c.name;
      document.getElementById('contractCounterparty').value = c.counterparty || '';
      document.getElementById('contractOriginalCode').value = c.originalCode || '';
      document.getElementById('contractDate').value = c.contractDate || '';
      document.getElementById('contractExpiryDate').value = c.expiryDate || '';
      document.getElementById('contractValue').value = c.value ? digitsToThousands(String(Math.round(Number(c.value)))) : '';
      document.getElementById('contractNote').value = c.note || '';
      document.getElementById('contractFilesMain').value = '';
      document.getElementById('contractFilesProposal').value = '';
      // Công ty/Phòng khoá cứng khi Sửa (server không áp dụng thay đổi 2
      // trường này — đã gắn vào mã hợp đồng từ lúc tạo).
      document.getElementById('contractCompanyFieldWrap').innerHTML = `<input type="text" readonly class="w-full border p-2 rounded text-sm bg-gray-100" value="${escapeJsAttr(companyNameById(c.companyId))}"><input type="hidden" id="contractCompanyId" value="${c.companyId}">`;
      document.getElementById('contractDeptFieldWrap').innerHTML = `<input type="text" readonly class="w-full border p-2 rounded text-sm bg-gray-100" value="${escapeJsAttr(c.deptName)}"><input type="hidden" id="contractDeptName" value="${escapeJsAttr(c.deptName)}">`;
      prefillRelatedDeptsState('contract', c.relatedDepts);
      document.getElementById('contractModal').classList.remove('hidden');
    }
    function closeContractModal() { document.getElementById('contractModal').classList.add('hidden'); }
    async function saveContract() {
      const editId = document.getElementById('editContractId').value;
      const name = document.getElementById('contractName').value.trim();
      const companyId = document.getElementById('contractCompanyId').value;
      const deptName = document.getElementById('contractDeptName').value;
      if (!name) return showToast('Vui lòng nhập tên hợp đồng.', 'warning');
      if (!companyId) return showToast('Vui lòng chọn Công ty.', 'warning');
      if (!deptName) return showToast('Vui lòng chọn Phòng.', 'warning');
      const payload = {
        name, companyId: Number(companyId), deptName,
        counterparty: document.getElementById('contractCounterparty').value.trim(),
        originalCode: document.getElementById('contractOriginalCode').value.trim(),
        contractDate: document.getElementById('contractDate').value || null,
        expiryDate: document.getElementById('contractExpiryDate').value || null,
        value: parseThousandsInput(document.getElementById('contractValue').value) || null,
        note: document.getElementById('contractNote').value.trim(),
        relatedDepts: getRelatedDeptsForSave('contract')
      };
      try {
        if (editId) {
          const result = await apiFetch(`/api/contracts/contracts/${editId}`, { method: 'PUT', body: JSON.stringify(payload) });
          showToast(result.resetToPending ? 'Đã lưu thay đổi — hợp đồng chuyển về Chờ duyệt.' : (result.changedCount ? 'Đã lưu thay đổi.' : 'Không có thay đổi nào.'), 'success');
        } else {
          const result = await apiFetch('/api/contracts', { method: 'POST', body: JSON.stringify(payload) });
          await uploadContractAttachmentFiles('CONTRACT', result.id, document.getElementById('contractFilesMain'), 'MAIN');
          await uploadContractAttachmentFiles('CONTRACT', result.id, document.getElementById('contractFilesProposal'), 'PROPOSAL');
          showToast(`Đã tạo hợp đồng [${result.code}], đang chờ duyệt.`, 'success');
        }
        closeContractModal();
        await reloadContractData();
        renderContractList();
      } catch (err) { showToast(err.message, 'danger'); }
    }

    // --- Modal: Phụ lục hợp đồng ---
    function openAddendumModal(contractId, replacesId) {
      contractId = Number(contractId);
      const c = ContractDB.contracts.find(x => x.id === contractId);
      document.getElementById('editAddendumId').value = '';
      document.getElementById('addendumEditNotice').classList.add('hidden');
      document.getElementById('addendumFilesWrap').classList.remove('hidden');
      document.getElementById('addendumSaveBtn').textContent = 'Gửi duyệt';
      document.getElementById('addendumContractLabel').value = c ? `${c.code} — ${c.name}` : '';
      document.getElementById('addendumContractId').value = contractId;
      document.getElementById('addendumName').value = '';
      document.getElementById('addendumDate').value = '';
      document.getElementById('addendumExpiryDate').value = '';
      document.getElementById('addendumNote').value = '';
      document.getElementById('addendumOriginalCode').value = '';
      document.getElementById('addendumFilesMain').value = '';
      document.getElementById('addendumFilesProposal').value = '';
      resetRelatedDeptsState('addendum');
      document.getElementById('addendumReplacesId').value = '';
      document.getElementById('addendumReplacesWrap').classList.add('hidden');
      document.getElementById('addendumModalTitle').textContent = '📎 Thêm Phụ lục hợp đồng';
      if (replacesId) {
        const ra = ContractDB.addendums.find(x => x.id === Number(replacesId));
        if (!ra) return;
        document.getElementById('addendumReplacesId').value = replacesId;
        document.getElementById('addendumReplacesLabel').value = `${ra.code} — ${ra.name}`;
        document.getElementById('addendumReplacesWrap').classList.remove('hidden');
        document.getElementById('addendumModalTitle').textContent = '⇄ Thêm Phụ lục thay thế';
      }
      document.getElementById('addendumModal').classList.remove('hidden');
    }
    function openEditAddendumModal(id) {
      const a = ContractDB.addendums.find(x => x.id === Number(id));
      if (!a) return;
      const c = ContractDB.contracts.find(x => x.id === a.contractId);
      document.getElementById('editAddendumId').value = a.id;
      document.getElementById('addendumEditNotice').classList.remove('hidden');
      document.getElementById('addendumFilesWrap').classList.add('hidden');
      document.getElementById('addendumSaveBtn').textContent = '💾 Lưu thay đổi';
      document.getElementById('addendumContractLabel').value = c ? `${c.code} — ${c.name}` : '';
      document.getElementById('addendumContractId').value = a.contractId;
      document.getElementById('addendumName').value = a.name;
      document.getElementById('addendumDate').value = a.addendumDate || '';
      document.getElementById('addendumExpiryDate').value = a.expiryDate || '';
      document.getElementById('addendumNote').value = a.note || '';
      document.getElementById('addendumOriginalCode').value = a.originalCode || '';
      document.getElementById('addendumFilesMain').value = '';
      document.getElementById('addendumFilesProposal').value = '';
      prefillRelatedDeptsState('addendum', a.relatedDepts);
      document.getElementById('addendumReplacesId').value = '';
      document.getElementById('addendumReplacesWrap').classList.add('hidden');
      document.getElementById('addendumModalTitle').textContent = `✎ Sửa Phụ lục [${a.code}]`;
      document.getElementById('addendumModal').classList.remove('hidden');
    }
    function closeAddendumModal() { document.getElementById('addendumModal').classList.add('hidden'); }
    async function saveAddendum() {
      const editId = document.getElementById('editAddendumId').value;
      const name = document.getElementById('addendumName').value.trim();
      const contractId = Number(document.getElementById('addendumContractId').value);
      const replacesAddendumId = document.getElementById('addendumReplacesId').value || null;
      if (!name) return showToast('Vui lòng nhập tên phụ lục.', 'warning');
      const payload = { name, contractId, replacesAddendumId, addendumDate: document.getElementById('addendumDate').value || null, expiryDate: document.getElementById('addendumExpiryDate').value || null, note: document.getElementById('addendumNote').value.trim(), originalCode: document.getElementById('addendumOriginalCode').value.trim(), relatedDepts: getRelatedDeptsForSave('addendum') };
      try {
        if (editId) {
          const result = await apiFetch(`/api/contracts/addendums/${editId}`, { method: 'PUT', body: JSON.stringify(payload) });
          showToast(result.resetToPending ? 'Đã lưu thay đổi — phụ lục chuyển về Chờ duyệt.' : (result.changedCount ? 'Đã lưu thay đổi.' : 'Không có thay đổi nào.'), 'success');
        } else {
          const result = await apiFetch('/api/contracts/addendums', { method: 'POST', body: JSON.stringify(payload) });
          await uploadContractAttachmentFiles('ADDENDUM', result.id, document.getElementById('addendumFilesMain'), 'MAIN');
          await uploadContractAttachmentFiles('ADDENDUM', result.id, document.getElementById('addendumFilesProposal'), 'PROPOSAL');
          showToast(`Đã tạo phụ lục [${result.code}], đang chờ duyệt.`, 'success');
        }
        closeAddendumModal();
        await reloadContractData();
        contractExpandedIds.add(contractId);
        renderContractList();
      } catch (err) { showToast(err.message, 'danger'); }
    }

    // --- Modal: Bảo lãnh phát hành (dùng chung thường/con/thay thế) ---
    function setGuaranteeHasTerm(hasTerm) {
      document.getElementById('guaranteeHasTermYes').classList.toggle('active', hasTerm);
      document.getElementById('guaranteeHasTermNo').classList.toggle('active', !hasTerm);
      // "Vô thời hạn" vẫn cần Ngày hiệu lực (ngày bắt đầu có hiệu lực), chỉ
      // ẩn/bỏ Ngày hết hạn — khác với trước đây ẩn luôn cả 2 ngày.
      document.getElementById('guaranteeExpiryDateWrap').classList.toggle('hidden', !hasTerm);
      document.getElementById('guaranteeModal').dataset.hasTerm = hasTerm ? '1' : '0';
    }
    function openGuaranteeModal(mode, refId) {
      document.getElementById('editGuaranteeId').value = '';
      document.getElementById('guaranteeEditNotice').classList.add('hidden');
      document.getElementById('guaranteeFilesWrap').classList.remove('hidden');
      document.getElementById('guaranteeSaveBtn').textContent = 'Gửi duyệt';
      document.getElementById('guaranteeContractId').value = '';
      document.getElementById('guaranteeAddendumId').value = '';
      document.getElementById('guaranteeParentId').value = '';
      document.getElementById('guaranteeReplacesId').value = '';
      document.getElementById('guaranteeReplacesWrap').classList.add('hidden');
      document.getElementById('guaranteeName').value = '';
      document.getElementById('guaranteeIssuer').value = '';
      document.getElementById('guaranteeOriginalCode').value = '';
      document.getElementById('guaranteeValue').value = '';
      document.getElementById('guaranteeNote').value = '';
      document.getElementById('guaranteeFilesMain').value = '';
      resetRelatedDeptsState('guarantee');
      setGuaranteeHasTerm(true);
      document.getElementById('guaranteeEffectiveDate').value = '';
      document.getElementById('guaranteeExpiryDate').value = '';

      let title = '🛡️ Thêm Bảo lãnh phát hành';
      let parentLabel = '';
      if (mode === 'contract') {
        const c = ContractDB.contracts.find(x => x.id === Number(refId));
        document.getElementById('guaranteeContractId').value = refId;
        parentLabel = c ? `Hợp đồng: ${c.code} — ${c.name}` : '';
      } else if (mode === 'addendum') {
        const a = ContractDB.addendums.find(x => x.id === Number(refId));
        document.getElementById('guaranteeAddendumId').value = refId;
        parentLabel = a ? `Phụ lục: ${a.code} — ${a.name}` : '';
      } else if (mode === 'child') {
        const pg = ContractDB.guarantees.find(x => x.id === Number(refId));
        document.getElementById('guaranteeParentId').value = refId;
        title = '↳ Thêm Bảo lãnh phát hành con';
        parentLabel = pg ? `Bảo lãnh cha: ${pg.code} — ${pg.name}` : '';
      } else if (mode === 'replace') {
        const rg = ContractDB.guarantees.find(x => x.id === Number(refId));
        if (!rg) return;
        if (rg.contractId) document.getElementById('guaranteeContractId').value = rg.contractId;
        if (rg.addendumId) document.getElementById('guaranteeAddendumId').value = rg.addendumId;
        document.getElementById('guaranteeReplacesId').value = refId;
        document.getElementById('guaranteeReplacesLabel').value = `${rg.code} — ${rg.name}`;
        document.getElementById('guaranteeReplacesWrap').classList.remove('hidden');
        title = '⇄ Thêm Bảo lãnh phát hành thay thế';
        parentLabel = `Gắn với: ${guaranteeParentRefLabel(rg)}`;
      }
      document.getElementById('guaranteeModalTitle').textContent = title;
      document.getElementById('guaranteeParentLabel').value = parentLabel;
      document.getElementById('guaranteeModal').classList.remove('hidden');
    }
    function openEditGuaranteeModal(id) {
      const g = ContractDB.guarantees.find(x => x.id === Number(id));
      if (!g) return;
      document.getElementById('editGuaranteeId').value = g.id;
      document.getElementById('guaranteeEditNotice').classList.remove('hidden');
      document.getElementById('guaranteeFilesWrap').classList.add('hidden');
      document.getElementById('guaranteeSaveBtn').textContent = '💾 Lưu thay đổi';
      document.getElementById('guaranteeContractId').value = g.contractId || '';
      document.getElementById('guaranteeAddendumId').value = g.addendumId || '';
      document.getElementById('guaranteeParentId').value = g.parentGuaranteeId || '';
      document.getElementById('guaranteeReplacesId').value = '';
      document.getElementById('guaranteeReplacesWrap').classList.add('hidden');
      document.getElementById('guaranteeName').value = g.name;
      document.getElementById('guaranteeIssuer').value = g.issuer || '';
      document.getElementById('guaranteeOriginalCode').value = g.originalCode || '';
      document.getElementById('guaranteeValue').value = g.value ? digitsToThousands(String(Math.round(Number(g.value)))) : '';
      document.getElementById('guaranteeNote').value = g.note || '';
      document.getElementById('guaranteeFilesMain').value = '';
      prefillRelatedDeptsState('guarantee', g.relatedDepts);
      setGuaranteeHasTerm(!!g.hasTerm);
      document.getElementById('guaranteeEffectiveDate').value = g.effectiveDate || '';
      document.getElementById('guaranteeExpiryDate').value = g.expiryDate || '';
      document.getElementById('guaranteeModalTitle').textContent = `✎ Sửa Bảo lãnh phát hành [${g.code}]`;
      document.getElementById('guaranteeParentLabel').value = `Gắn với: ${guaranteeParentRefLabel(g)}`;
      document.getElementById('guaranteeModal').classList.remove('hidden');
    }
    function closeGuaranteeModal() { document.getElementById('guaranteeModal').classList.add('hidden'); }
    async function saveGuarantee() {
      const editId = document.getElementById('editGuaranteeId').value;
      const name = document.getElementById('guaranteeName').value.trim();
      if (!name) return showToast('Vui lòng nhập tên bảo lãnh.', 'warning');
      const hasTerm = document.getElementById('guaranteeModal').dataset.hasTerm === '1';
      const effectiveDate = document.getElementById('guaranteeEffectiveDate').value;
      const expiryDate = document.getElementById('guaranteeExpiryDate').value;
      if (!effectiveDate) return showToast('Vui lòng nhập Ngày hiệu lực.', 'warning');
      if (hasTerm && !expiryDate) return showToast('Bảo lãnh có thời hạn phải nhập Ngày hết hạn.', 'warning');
      const contractId = document.getElementById('guaranteeContractId').value;
      const addendumId = document.getElementById('guaranteeAddendumId').value;
      const parentGuaranteeId = document.getElementById('guaranteeParentId').value;
      const replacesGuaranteeId = document.getElementById('guaranteeReplacesId').value;
      const payload = {
        name,
        contractId: contractId ? Number(contractId) : null,
        addendumId: addendumId ? Number(addendumId) : null,
        parentGuaranteeId: parentGuaranteeId ? Number(parentGuaranteeId) : null,
        replacesGuaranteeId: replacesGuaranteeId ? Number(replacesGuaranteeId) : null,
        issuer: document.getElementById('guaranteeIssuer').value.trim(),
        originalCode: document.getElementById('guaranteeOriginalCode').value.trim(),
        value: parseThousandsInput(document.getElementById('guaranteeValue').value) || null,
        note: document.getElementById('guaranteeNote').value.trim(),
        hasTerm, effectiveDate, expiryDate: hasTerm ? expiryDate : null,
        relatedDepts: getRelatedDeptsForSave('guarantee')
      };
      try {
        if (editId) {
          const result = await apiFetch(`/api/contracts/guarantees/${editId}`, { method: 'PUT', body: JSON.stringify(payload) });
          showToast(result.resetToPending ? 'Đã lưu thay đổi — bảo lãnh chuyển về Chờ duyệt.' : (result.changedCount ? 'Đã lưu thay đổi.' : 'Không có thay đổi nào.'), 'success');
        } else {
          const result = await apiFetch('/api/contracts/guarantees', { method: 'POST', body: JSON.stringify(payload) });
          await uploadContractAttachmentFiles('GUARANTEE', result.id, document.getElementById('guaranteeFilesMain'), 'MAIN');
          showToast(`Đã tạo bảo lãnh [${result.code}], đang chờ duyệt.`, 'success');
        }
        closeGuaranteeModal();
        await reloadContractData();
        renderContractList();
        if (!document.getElementById('contractSubGuarantees').classList.contains('hidden')) renderGuaranteeFlatList();
      } catch (err) { showToast(err.message, 'danger'); }
    }

    // --- Duyệt / Từ chối (3 loại văn bản dùng chung 1 hàm quyết định) ---
    async function approveContract(id) { await decideContractItem('contracts', id, 'approve', 'hợp đồng'); }
    async function rejectContract(id) { await decideContractItem('contracts', id, 'reject', 'hợp đồng'); }
    async function approveAddendum(id) { await decideContractItem('addendums', id, 'approve', 'phụ lục'); }
    async function rejectAddendum(id) { await decideContractItem('addendums', id, 'reject', 'phụ lục'); }
    async function approveGuarantee(id) { await decideContractItem('guarantees', id, 'approve', 'bảo lãnh phát hành'); }
    async function rejectGuarantee(id) { await decideContractItem('guarantees', id, 'reject', 'bảo lãnh phát hành'); }
    async function decideContractItem(entityPath, id, action, label) {
      let reason = null;
      if (action === 'reject') {
        reason = await showPrompt({ title: `Từ chối ${label}`, message: 'Lý do từ chối (tùy chọn):', placeholder: 'VD: thiếu thông tin, sai số liệu...' });
        if (reason === null) return;
      } else {
        const ok = await showConfirm({ title: `Duyệt ${label}`, message: `Xác nhận duyệt ${label} này?`, confirmText: 'Duyệt' });
        if (!ok) return;
      }
      try {
        await apiFetch(`/api/contracts/${entityPath}/${id}/${action}`, { method: 'POST', body: JSON.stringify({ reason }) });
        showToast(action === 'approve' ? `Đã duyệt ${label}.` : `Đã từ chối ${label}.`, 'success');
        await reloadContractData();
        renderContractList();
        if (!document.getElementById('contractSubGuarantees').classList.contains('hidden')) renderGuaranteeFlatList();
      } catch (err) { showToast(err.message, 'danger'); }
    }

    // --- Cầu nối cho menu "⋮ Thao tác" (Hợp đồng/Bảo lãnh) — đóng menu đang mở
    // TRƯỚC khi thực hiện thao tác chính, giống hệt quy ước đã dùng cho menu
    // "⋮" của bảng Tài liệu/Ngân sách (xem openDocDetailModalFromMenu...).
    function approveContractFromMenu(id) { closeAllRowMenus(); approveContract(id); }
    function rejectContractFromMenu(id) { closeAllRowMenus(); rejectContract(id); }
    function terminateContractFromMenu(id) { closeAllRowMenus(); terminateContract(id); }
    function deleteContractFromMenu(id) { closeAllRowMenus(); deleteContract(id); }
    function printContractFromMenu(type, id) { closeAllRowMenus(); printContractRecord(type, id); }
    function approveGuaranteeFromMenu(id) { closeAllRowMenus(); approveGuarantee(id); }
    function rejectGuaranteeFromMenu(id) { closeAllRowMenus(); rejectGuarantee(id); }
    function deleteGuaranteeFromMenu(id) { closeAllRowMenus(); deleteGuarantee(id); }
    function deactivateGuaranteeFromMenu(id) { closeAllRowMenus(); deactivateGuarantee(id); }
    function endGuaranteeObligationFromMenu(id) { closeAllRowMenus(); endGuaranteeObligation(id); }
    function openGuaranteeViewModalFromMenu(id) { closeAllRowMenus(); openGuaranteeViewModal(id); }
    function downloadGuaranteeAttachmentFromMenu(id) { closeAllRowMenus(); downloadGuaranteeAttachment(id); }
    function downloadContractAttachmentFromMenu(id) { closeAllRowMenus(); downloadContractAttachment(id); }
    function openEditContractModalFromMenu(id) { closeAllRowMenus(); openEditContractModal(id); }
    function openEditAddendumModalFromMenu(id) { closeAllRowMenus(); openEditAddendumModal(id); }
    function openEditGuaranteeModalFromMenu(id) { closeAllRowMenus(); openEditGuaranteeModal(id); }
    function openCtrHistoryModalFromMenu(recordType, id) { closeAllRowMenus(); openCtrHistoryModal(recordType, id); }

    // --- "🕘 Lịch sử thay đổi" — ghi lại mọi lần Sửa Hợp đồng/Phụ lục/Bảo
    // lãnh (xem recordContractChanges() ở server.js). ---
    async function openCtrHistoryModal(recordType, id) {
      const content = document.getElementById('ctrHistoryContent');
      content.innerHTML = '<div class="p-4 text-center text-gray-500 text-sm">⏳ Đang tải lịch sử...</div>';
      document.getElementById('ctrHistoryModal').classList.remove('hidden');
      try {
        const data = await apiFetch(`/api/contracts/history/${recordType}/${id}`);
        const rows = data.history || [];
        content.innerHTML = rows.length ? `
          <table class="w-full text-xs border-collapse">
            <thead><tr class="bg-gray-50 text-left"><th class="border p-2">Thời gian</th><th class="border p-2">Người sửa</th><th class="border p-2">Trường</th><th class="border p-2">Giá trị cũ</th><th class="border p-2">Giá trị mới</th></tr></thead>
            <tbody>${rows.map(r => `<tr><td class="border p-2 whitespace-nowrap">${escapeHtml(r.changedAt)}</td><td class="border p-2">${escapeHtml(r.changedBy)}</td><td class="border p-2 font-semibold">${escapeHtml(r.fieldLabel)}</td><td class="border p-2 text-gray-500">${escapeHtml(r.oldValue)}</td><td class="border p-2 text-gray-800">${escapeHtml(r.newValue)}</td></tr>`).join('')}</tbody>
          </table>` : '<div class="p-4 text-center text-gray-400 italic text-sm">Chưa có lần sửa nào.</div>';
      } catch (err) {
        content.innerHTML = `<div class="p-4 text-center text-red-600 text-sm">${escapeHtml(err.message || 'Không thể tải lịch sử thay đổi.')}</div>`;
      }
    }
    function closeCtrHistoryModal() { document.getElementById('ctrHistoryModal').classList.add('hidden'); }

    // --- Thanh lý/Chấm dứt Hợp đồng (một chiều, CHỈ contractManager/Admin) ---
    async function terminateContract(id) {
      const note = await showPrompt({ title: 'Thanh lý Hợp đồng', message: 'Ghi chú thanh lý (tùy chọn):', placeholder: 'VD: hai bên đã tất toán, chấm dứt trước hạn...' });
      if (note === null) return;
      const ok = await showConfirm({ title: 'Thanh lý Hợp đồng', message: 'Xác nhận thanh lý/chấm dứt hợp đồng này? Không thể hoàn tác.', danger: true, confirmText: 'Thanh lý' });
      if (!ok) return;
      try {
        await apiFetch(`/api/contracts/${id}/terminate`, { method: 'POST', body: JSON.stringify({ note }) });
        showToast('Đã thanh lý hợp đồng.', 'success');
        await reloadContractData();
        renderContractList();
      } catch (err) { showToast(err.message, 'danger'); }
    }

    // --- Bảo lãnh phát hành: 2 nút chủ động chuyển trạng thái cuối (một
    // chiều, CHỈ contractManager/Admin — cùng quyền với Thanh lý Hợp đồng).
    // Khác nhau về Ý NGHĨA nghiệp vụ: "Hết hiệu lực" = bảo lãnh không còn
    // hiệu lực nữa dù còn hạn; "Chấm dứt nghĩa vụ bảo lãnh" = bên bảo lãnh
    // không còn nghĩa vụ phải thực hiện nữa (do người dùng quyết định, không
    // phải do hết hạn). Cả 2 đều cascade xuống toàn bộ bảo lãnh con (mọi
    // cấp) đang hiệu lực bên trong — xem server /deactivate, /end-obligation. ---
    async function deactivateGuarantee(id) {
      const ok = await showConfirm({ title: 'Hết hiệu lực Bảo lãnh', message: 'Xác nhận chuyển bảo lãnh này (và bảo lãnh con bên trong) sang "Hết hiệu lực"? Không thể hoàn tác.', danger: true, confirmText: 'Hết hiệu lực' });
      if (!ok) return;
      try {
        await apiFetch(`/api/contracts/guarantees/${id}/deactivate`, { method: 'POST' });
        showToast('Đã chuyển bảo lãnh sang Hết hiệu lực.', 'success');
        await reloadContractData();
        renderContractList();
        if (!document.getElementById('contractSubGuarantees').classList.contains('hidden')) renderGuaranteeFlatList();
      } catch (err) { showToast(err.message, 'danger'); }
    }
    async function endGuaranteeObligation(id) {
      const ok = await showConfirm({ title: 'Chấm dứt nghĩa vụ bảo lãnh', message: 'Xác nhận chuyển bảo lãnh này (và bảo lãnh con bên trong) sang "Chấm dứt nghĩa vụ bảo lãnh"? Không thể hoàn tác.', danger: true, confirmText: 'Chấm dứt nghĩa vụ' });
      if (!ok) return;
      try {
        await apiFetch(`/api/contracts/guarantees/${id}/end-obligation`, { method: 'POST' });
        showToast('Đã chấm dứt nghĩa vụ bảo lãnh.', 'success');
        await reloadContractData();
        renderContractList();
        if (!document.getElementById('contractSubGuarantees').classList.contains('hidden')) renderGuaranteeFlatList();
      } catch (err) { showToast(err.message, 'danger'); }
    }

    // --- Xóa vĩnh viễn (CHỈ Admin) — hỗ trợ dọn dữ liệu, xóa cuốn chiếu toàn
    // bộ Phụ lục/Bảo lãnh/đính kèm liên quan, không khôi phục lại được. ---
    async function deleteContract(id) {
      const c = ContractDB.contracts.find(x => x.id === id);
      if (!c) return;
      const ok = await showConfirm({ title: 'Xóa vĩnh viễn Hợp đồng', message: `Xóa vĩnh viễn hợp đồng [${c.code}] "${c.name}"? Toàn bộ Phụ lục, Bảo lãnh và file đính kèm liên quan sẽ bị xóa theo, KHÔNG thể khôi phục.`, danger: true, confirmText: 'Xóa vĩnh viễn' });
      if (!ok) return;
      try {
        await apiFetch(`/api/contracts/contracts/${id}`, { method: 'DELETE' });
        showToast('Đã xóa vĩnh viễn hợp đồng.', 'success');
        contractExpandedIds.delete(id);
        await reloadContractData();
        renderContractList();
        if (!document.getElementById('contractSubGuarantees').classList.contains('hidden')) renderGuaranteeFlatList();
      } catch (err) { showToast(err.message, 'danger'); }
    }
    async function deleteAddendum(id) {
      const a = ContractDB.addendums.find(x => x.id === id);
      if (!a) return;
      const ok = await showConfirm({ title: 'Xóa vĩnh viễn Phụ lục', message: `Xóa vĩnh viễn phụ lục [${a.code}] "${a.name}"? Toàn bộ Bảo lãnh và file đính kèm gắn theo sẽ bị xóa theo, KHÔNG thể khôi phục.`, danger: true, confirmText: 'Xóa vĩnh viễn' });
      if (!ok) return;
      try {
        await apiFetch(`/api/contracts/addendums/${id}`, { method: 'DELETE' });
        showToast('Đã xóa vĩnh viễn phụ lục.', 'success');
        await reloadContractData();
        renderContractList();
        if (!document.getElementById('contractSubGuarantees').classList.contains('hidden')) renderGuaranteeFlatList();
      } catch (err) { showToast(err.message, 'danger'); }
    }
    async function deleteGuarantee(id) {
      const g = ContractDB.guarantees.find(x => x.id === id);
      if (!g) return;
      const hasChildren = ContractDB.guarantees.some(x => x.parentGuaranteeId === id);
      const ok = await showConfirm({ title: 'Xóa vĩnh viễn Bảo lãnh', message: `Xóa vĩnh viễn bảo lãnh [${g.code}] "${g.name}"?${hasChildren ? ' Các bảo lãnh con gắn theo cũng sẽ bị xóa theo.' : ''} KHÔNG thể khôi phục.`, danger: true, confirmText: 'Xóa vĩnh viễn' });
      if (!ok) return;
      try {
        await apiFetch(`/api/contracts/guarantees/${id}`, { method: 'DELETE' });
        showToast('Đã xóa vĩnh viễn bảo lãnh.', 'success');
        await reloadContractData();
        renderContractList();
        if (!document.getElementById('contractSubGuarantees').classList.contains('hidden')) renderGuaranteeFlatList();
      } catch (err) { showToast(err.message, 'danger'); }
    }

    // --- Báo cáo module Hợp đồng & Bảo lãnh — tính hoàn toàn từ dữ liệu đã
    // tải sẵn trong ContractDB (giống cách các báo cáo License/Ngân sách
    // dùng dữ liệu đã tải, không gọi thêm API riêng). ---
    let ctrRepActiveTab = 1;
    const ctrRepState = { hdExpiryDays: 30, blExpiryDays: 30 };
    let ctrRepHdExpiryExport = { header: [], rows: [], filename: 'hop_dong_sap_het_han.xlsx' };
    let ctrRepBlExpiryExport = { header: [], rows: [], filename: 'bao_lanh_sap_het_han.xlsx' };
    let ctrRepByUnitExport = { header: [], rows: [], filename: 'thong_ke_hop_dong_theo_don_vi.xlsx' };
    let ctrRepDetailExport = { header: [], rows: [], filename: 'bao_cao_chi_tiet.xlsx' };
    // Trạng thái bộ lọc panel 5 "Báo cáo chi tiết" — statuses rỗng = không lọc
    // theo trạng thái (hiện tất cả).
    const ctrRepDetailFilters = { search: '', statuses: new Set(), companyId: '' };
    // Toàn bộ mã trạng thái hiện có của Hợp đồng/Phụ lục/Bảo lãnh — ĐỒNG BỘ
    // với contractStatusPlainLabel()/contractStatusBadge() ở trên, để báo cáo
    // không bao giờ thiếu trạng thái mới phát sinh sau này.
    const CTR_REP_ALL_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'TERMINATED', 'EXPIRED', 'REPLACED', 'INACTIVE', 'OBLIGATION_END'];

    function switchContractReportTab(n) {
      ctrRepActiveTab = Number(n);
      for (let i = 1; i <= 5; i++) {
        document.getElementById('ctrRepPanel' + i).classList.toggle('hidden', i !== ctrRepActiveTab);
        document.getElementById('btnCtrRepTab' + i).classList.toggle('active', i === ctrRepActiveTab);
      }
      if (ctrRepActiveTab === 5) renderCtrRepDetail();
    }
    function daysUntil(dateIso) {
      if (!dateIso) return null;
      const target = new Date(dateIso + 'T00:00:00');
      const today = new Date(); today.setHours(0, 0, 0, 0);
      return Math.round((target - today) / 86400000);
    }
    function remainingDaysLabel(days) {
      if (days === null) return '—';
      if (days < 0) return `<span class="text-red-600 font-semibold">Quá hạn ${Math.abs(days)} ngày</span>`;
      if (days === 0) return `<span class="text-red-600 font-semibold">Hết hạn hôm nay</span>`;
      return `<span class="${days <= 7 ? 'text-amber-600 font-semibold' : ''}">Còn ${days} ngày</span>`;
    }
    function renderContractReports() {
      renderCtrRepOverview();
      renderCtrRepHdExpiry();
      renderCtrRepBlExpiry();
      renderCtrRepByUnit();
      renderCtrRepDetail();
    }
    function renderCtrRepOverview() {
      const hd = ContractDB.contracts;
      const pl = ContractDB.addendums;
      const bl = ContractDB.guarantees;
      document.getElementById('ctrRepHdPending').textContent = hd.filter(c => c.status === 'PENDING').length;
      document.getElementById('ctrRepHdApproved').textContent = hd.filter(c => c.status === 'APPROVED').length;
      document.getElementById('ctrRepHdRejected').textContent = hd.filter(c => c.status === 'REJECTED').length;
      document.getElementById('ctrRepHdTerminated').textContent = hd.filter(c => c.status === 'TERMINATED').length;
      document.getElementById('ctrRepPlPending').textContent = pl.filter(a => a.status === 'PENDING').length;
      document.getElementById('ctrRepPlApproved').textContent = pl.filter(a => a.status === 'APPROVED').length;
      document.getElementById('ctrRepBlPending').textContent = bl.filter(g => g.status === 'PENDING').length;
      document.getElementById('ctrRepBlApproved').textContent = bl.filter(g => g.status === 'APPROVED').length;
      const hdTotal = hd.filter(c => c.status === 'APPROVED').reduce((s, c) => s + (Number(c.value) || 0), 0);
      const blTotal = bl.filter(g => g.status === 'APPROVED').reduce((s, g) => s + (Number(g.value) || 0), 0);
      document.getElementById('ctrRepHdTotalValue').textContent = formatMoney(hdTotal);
      document.getElementById('ctrRepBlTotalValue').textContent = formatMoney(blTotal);
    }
    function onCtrRepHdExpiryDaysChange(days) {
      ctrRepState.hdExpiryDays = Number(days);
      [7, 15, 30, 60, 90].forEach(d => document.getElementById('btnCtrRepHdExpiry' + d).classList.toggle('active', d === ctrRepState.hdExpiryDays));
      renderCtrRepHdExpiry();
    }
    function onCtrRepBlExpiryDaysChange(days) {
      ctrRepState.blExpiryDays = Number(days);
      [7, 15, 30, 60, 90].forEach(d => document.getElementById('btnCtrRepBlExpiry' + d).classList.toggle('active', d === ctrRepState.blExpiryDays));
      renderCtrRepBlExpiry();
    }
    function renderCtrRepHdExpiry() {
      const rows = ContractDB.contracts
        .filter(c => c.status === 'APPROVED' && c.expiryDate)
        .map(c => ({ c, days: daysUntil(c.expiryDate) }))
        .filter(x => x.days !== null && x.days <= ctrRepState.hdExpiryDays)
        .sort((a, b) => a.days - b.days);
      document.getElementById('ctrRepHdExpiryBody').innerHTML = rows.length ? rows.map(({ c, days }) => `
        <tr class="hover:bg-gray-50">
          <td class="border p-2 font-mono text-[11px]">${escapeHtml(c.code)}</td>
          <td class="border p-2">${escapeHtml(c.name)}</td>
          <td class="border p-2">${escapeHtml(companyNameById(c.companyId))}</td>
          <td class="border p-2">${escapeHtml(c.deptName)}</td>
          <td class="border p-2 text-center">${escapeHtml(fmtDateVN(c.expiryDate))}</td>
          <td class="border p-2 text-center">${remainingDaysLabel(days)}</td>
          <td class="border p-2 text-right">${c.value ? formatMoney(c.value) : '—'}</td>
        </tr>`).join('') : '<tr><td colspan="7" class="text-center p-4 text-gray-500">Không có hợp đồng nào sắp hết hạn trong mốc đã chọn.</td></tr>';
      ctrRepHdExpiryExport = {
        header: ['Mã', 'Tên hợp đồng', 'Công ty', 'Phòng', 'Ngày hết hạn', 'Số ngày còn lại', 'Giá trị'],
        rows: rows.map(({ c, days }) => [c.code, c.name, companyNameById(c.companyId), c.deptName, fmtDateVN(c.expiryDate), days, c.value || 0]),
        filename: `hop_dong_sap_het_han_${ctrRepState.hdExpiryDays}ngay.xlsx`
      };
    }
    function renderCtrRepBlExpiry() {
      const rows = ContractDB.guarantees
        .filter(g => g.status === 'APPROVED' && g.hasTerm && g.expiryDate)
        .map(g => ({ g, days: daysUntil(g.expiryDate) }))
        .filter(x => x.days !== null && x.days <= ctrRepState.blExpiryDays)
        .sort((a, b) => a.days - b.days);
      document.getElementById('ctrRepBlExpiryBody').innerHTML = rows.length ? rows.map(({ g, days }) => `
        <tr class="hover:bg-gray-50">
          <td class="border p-2 font-mono text-[11px]">${escapeHtml(g.code)}</td>
          <td class="border p-2">${escapeHtml(g.name)}</td>
          <td class="border p-2 text-[11px]">${escapeHtml(guaranteeParentRefLabel(g))}</td>
          <td class="border p-2">${escapeHtml(g.issuer || '—')}</td>
          <td class="border p-2 text-center">${escapeHtml(fmtDateVN(g.expiryDate))}</td>
          <td class="border p-2 text-center">${remainingDaysLabel(days)}</td>
          <td class="border p-2 text-right">${g.value ? formatMoney(g.value) : '—'}</td>
        </tr>`).join('') : '<tr><td colspan="7" class="text-center p-4 text-gray-500">Không có bảo lãnh nào sắp hết hạn trong mốc đã chọn.</td></tr>';
      ctrRepBlExpiryExport = {
        header: ['Mã', 'Tên bảo lãnh', 'Gắn với', 'Đơn vị phát hành', 'Ngày hết hạn', 'Số ngày còn lại', 'Giá trị'],
        rows: rows.map(({ g, days }) => [g.code, g.name, guaranteeParentRefLabel(g), g.issuer || '', fmtDateVN(g.expiryDate), days, g.value || 0]),
        filename: `bao_lanh_sap_het_han_${ctrRepState.blExpiryDays}ngay.xlsx`
      };
    }
    function renderCtrRepByUnit() {
      const groups = new Map();
      ContractDB.contracts.forEach(c => {
        const key = `${c.companyId}|||${c.deptName}`;
        if (!groups.has(key)) groups.set(key, { companyId: c.companyId, deptName: c.deptName, hdCount: 0, hdValue: 0, blCount: 0, blValue: 0 });
        const g = groups.get(key);
        g.hdCount++;
        g.hdValue += Number(c.value) || 0;
      });
      ContractDB.guarantees.forEach(g => {
        let contractId = g.contractId;
        if (!contractId && g.addendumId) {
          const a = ContractDB.addendums.find(x => x.id === g.addendumId);
          contractId = a ? a.contractId : null;
        }
        const c = ContractDB.contracts.find(x => x.id === contractId);
        if (!c) return;
        const key = `${c.companyId}|||${c.deptName}`;
        if (!groups.has(key)) groups.set(key, { companyId: c.companyId, deptName: c.deptName, hdCount: 0, hdValue: 0, blCount: 0, blValue: 0 });
        const row = groups.get(key);
        row.blCount++;
        row.blValue += Number(g.value) || 0;
      });
      const rows = Array.from(groups.values()).sort((a, b) => companyNameById(a.companyId).localeCompare(companyNameById(b.companyId)) || a.deptName.localeCompare(b.deptName));
      document.getElementById('ctrRepByUnitBody').innerHTML = rows.length ? rows.map(r => `
        <tr class="hover:bg-gray-50">
          <td class="border p-2">${escapeHtml(companyNameById(r.companyId))}</td>
          <td class="border p-2">${escapeHtml(r.deptName)}</td>
          <td class="border p-2 text-center">${r.hdCount}</td>
          <td class="border p-2 text-right">${formatMoney(r.hdValue)}</td>
          <td class="border p-2 text-center">${r.blCount}</td>
          <td class="border p-2 text-right">${formatMoney(r.blValue)}</td>
        </tr>`).join('') : '<tr><td colspan="6" class="text-center p-4 text-gray-500">Chưa có dữ liệu.</td></tr>';
      ctrRepByUnitExport = {
        header: ['Công ty', 'Phòng', 'Số hợp đồng', 'Tổng giá trị hợp đồng', 'Số bảo lãnh', 'Tổng giá trị bảo lãnh'],
        rows: rows.map(r => [companyNameById(r.companyId), r.deptName, r.hdCount, r.hdValue, r.blCount, r.blValue]),
        filename: 'thong_ke_hop_dong_theo_don_vi.xlsx'
      };
    }
    function exportCtrRepHdExpiryXlsx() {
      if (!ctrRepHdExpiryExport.rows.length) return showToast('Không có dữ liệu để xuất.', 'warning');
      downloadXlsxFile(ctrRepHdExpiryExport.filename, ctrRepHdExpiryExport.header, ctrRepHdExpiryExport.rows);
    }
    function exportCtrRepBlExpiryXlsx() {
      if (!ctrRepBlExpiryExport.rows.length) return showToast('Không có dữ liệu để xuất.', 'warning');
      downloadXlsxFile(ctrRepBlExpiryExport.filename, ctrRepBlExpiryExport.header, ctrRepBlExpiryExport.rows);
    }
    function exportCtrRepByUnitXlsx() {
      if (!ctrRepByUnitExport.rows.length) return showToast('Không có dữ liệu để xuất.', 'warning');
      downloadXlsxFile(ctrRepByUnitExport.filename, ctrRepByUnitExport.header, ctrRepByUnitExport.rows);
    }

    // --- Panel 5 "Báo cáo chi tiết" — cây Hợp đồng ➜ Phụ lục/Bảo lãnh ➜ Bảo
    // lãnh con, ĐẦY ĐỦ mọi trạng thái hiện có (không chỉ Chờ duyệt/Đã duyệt
    // như 2 bản báo cáo xuất Excel cũ ở trên) + cột Mã gốc + lọc theo Từ
    // khóa/Trạng thái/Công ty. Lọc ở mức Hợp đồng (còn giữ NGUYÊN cả cây bên
    // trong khi 1 Hợp đồng đã khớp lọc) — giống cách lọc "⇄ Có Phụ lục/Bảo
    // lãnh đã thay thế" đã có ở tab Hợp đồng, không phát sinh cơ chế lọc-cắt-
    // cây mới. ---
    function ctrRepDetailGuaranteeRows(g, level, out) {
      out.push({ type: g.parentGuaranteeId ? 'BLCON' : 'BL', level, rec: g });
      guaranteeChildrenOf(g.id).forEach(child => ctrRepDetailGuaranteeRows(child, level + 1, out));
    }
    // Toàn bộ dòng (HĐ + Phụ lục + Bảo lãnh mọi cấp) của 1 Hợp đồng, để vừa
    // dùng xét lọc (có dòng nào khớp không) vừa dùng hiển thị (giữ nguyên cả
    // cây nếu đã khớp).
    function ctrRepDetailContractTreeRows(c) {
      const out = [{ type: 'HD', level: 0, rec: c }];
      const addendums = ContractDB.addendums.filter(a => a.contractId === c.id);
      addendums.forEach(a => {
        out.push({ type: 'PL', level: 1, rec: a });
        ContractDB.guarantees.filter(g => g.addendumId === a.id && !g.parentGuaranteeId)
          .forEach(g => ctrRepDetailGuaranteeRows(g, 2, out));
      });
      ContractDB.guarantees.filter(g => g.contractId === c.id && !g.parentGuaranteeId)
        .forEach(g => ctrRepDetailGuaranteeRows(g, 1, out));
      return out;
    }
    // Nhãn "Thuộc về" — tham chiếu CHA TRỰC TIẾP đúng 1 cấp (khác
    // guaranteeParentRefLabel vốn leo thẳng lên tới Hợp đồng/Phụ lục gốc) —
    // để trả lời rõ từng dòng 1: Phụ lục thuộc Hợp đồng nào, Bảo lãnh thuộc
    // Hợp đồng/Phụ lục nào, Bảo lãnh con thuộc đúng Bảo lãnh cha nào (không
    // gộp tắt lên tận gốc, tránh mất thông tin khi lồng nhiều cấp).
    function ctrRepDetailDirectParentLabel(type, rec) {
      if (type === 'HD') return '—';
      if (type === 'PL') {
        const c = ContractDB.contracts.find(x => x.id === rec.contractId);
        return c ? `HĐ: ${c.code}` : '—';
      }
      if (type === 'BL') {
        if (rec.addendumId) {
          const a = ContractDB.addendums.find(x => x.id === rec.addendumId);
          return a ? `PL: ${a.code}` : '—';
        }
        const c = ContractDB.contracts.find(x => x.id === rec.contractId);
        return c ? `HĐ: ${c.code}` : '—';
      }
      const p = ContractDB.guarantees.find(x => x.id === rec.parentGuaranteeId);
      return p ? `BL: ${p.code}` : '—';
    }
    function ctrRepDetailNodeMatches(node, search, statusSet) {
      if (statusSet.size && !statusSet.has(node.status)) return false;
      if (!search) return true;
      const partner = node.counterparty || node.issuer || '';
      return `${node.code} ${node.name} ${node.originalCode || ''} ${partner}`.toLowerCase().includes(search);
    }
    function onCtrRepDetailSearchInput() {
      ctrRepDetailFilters.search = document.getElementById('ctrRepDetailSearch').value;
      renderCtrRepDetail();
    }
    function onCtrRepDetailCompanyChange() {
      ctrRepDetailFilters.companyId = document.getElementById('ctrRepDetailCompany').value;
      renderCtrRepDetail();
    }
    function toggleCtrRepDetailStatus(status, checked) {
      if (checked) ctrRepDetailFilters.statuses.add(status); else ctrRepDetailFilters.statuses.delete(status);
      renderCtrRepDetail();
    }
    function clearCtrRepDetailFilters() {
      ctrRepDetailFilters.search = '';
      ctrRepDetailFilters.companyId = '';
      ctrRepDetailFilters.statuses.clear();
      document.getElementById('ctrRepDetailSearch').value = '';
      document.getElementById('ctrRepDetailCompany').value = '';
      document.querySelectorAll('.ctrRepDetailStatusCb').forEach(cb => cb.checked = false);
      renderCtrRepDetail();
    }
    function renderCtrRepDetail() {
      const companySelect = document.getElementById('ctrRepDetailCompany');
      // Chỉ điền option 1 lần (giữ nguyên lựa chọn đang chọn) — render lại
      // nhiều lần mỗi khi gõ Từ khóa không được reset mất lựa chọn Công ty.
      if (companySelect && companySelect.options.length <= 1) {
        companySelect.innerHTML = '<option value="">-- Tất cả Công ty --</option>' +
          ContractDB.companies.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
      }
      const f = ctrRepDetailFilters;
      const search = f.search.trim().toLowerCase();
      const statusSet = f.statuses;
      const companyId = f.companyId ? Number(f.companyId) : null;

      const matchedRows = [];
      ContractDB.contracts
        .filter(c => !companyId || c.companyId === companyId)
        .sort((a, b) => (b.id || 0) - (a.id || 0))
        .forEach(c => {
          const treeRows = ctrRepDetailContractTreeRows(c);
          const anyMatch = treeRows.some(r => ctrRepDetailNodeMatches(r.rec, search, statusSet));
          if (anyMatch) matchedRows.push(...treeRows);
        });

      const TYPE_LABEL = { HD: 'Hợp đồng', PL: 'Phụ lục', BL: 'Bảo lãnh', BLCON: 'Bảo lãnh con' };
      // Khung màu riêng theo Loại (giống màu demo đã gửi) để phân biệt rõ
      // từng cấp ngay cả khi thụt lề ít nhìn thấy trên màn hình hẹp, cộng
      // thêm "↳" + viền trái đậm theo cấp để thấy ngay đường phân cấp.
      const TYPE_ROW_BG = { HD: 'bg-blue-50', PL: 'bg-indigo-50', BL: 'bg-green-50', BLCON: 'bg-amber-50' };
      document.getElementById('ctrRepDetailBody').innerHTML = matchedRows.length ? matchedRows.map(({ type, level, rec }) => {
        const partner = type === 'HD' ? (rec.counterparty || '—') : (rec.issuer || (type === 'PL' ? '—' : '—'));
        const company = type === 'HD' ? companyNameById(rec.companyId) : '';
        const dept = type === 'HD' ? rec.deptName : '';
        const date1 = rec.contractDate || rec.addendumDate || rec.effectiveDate || '';
        const date2 = rec.expiryDate || '';
        const nameCell = `${level > 0 ? `<span class="text-gray-400">${'　'.repeat(level - 1)}↳</span> ` : ''}${escapeHtml(rec.name)}`;
        return `
        <tr class="hover:bg-gray-50 ${TYPE_ROW_BG[type] || ''}">
          <td class="border p-2 text-[11px] font-semibold">${escapeHtml(TYPE_LABEL[type])}</td>
          <td class="border p-2 font-mono text-[11px]">${escapeHtml(rec.code)}</td>
          <td class="border p-2 text-[11px] text-gray-600">${escapeHtml(ctrRepDetailDirectParentLabel(type, rec))}</td>
          <td class="border p-2 text-[11px]">${escapeHtml(rec.originalCode || '—')}</td>
          <td class="border p-2" style="padding-left:${8 + level * 20}px; border-left:${level > 0 ? '3px solid #cbd5e1' : 'none'}">${nameCell}</td>
          <td class="border p-2">${escapeHtml(company)}</td>
          <td class="border p-2">${escapeHtml(dept)}</td>
          <td class="border p-2">${escapeHtml(partner)}</td>
          <td class="border p-2 text-right">${rec.value ? formatMoney(rec.value) : '—'}</td>
          <td class="border p-2 text-center">${date1 ? escapeHtml(fmtDateVN(date1)) : '—'}</td>
          <td class="border p-2 text-center">${date2 ? escapeHtml(fmtDateVN(date2)) : '—'}</td>
          <td class="border p-2 text-center">${contractStatusBadge(rec.status)}</td>
        </tr>`;
      }).join('') : '<tr><td colspan="12" class="text-center p-4 text-gray-500">Không có dữ liệu khớp bộ lọc.</td></tr>';

      ctrRepDetailExport = {
        header: ['Loại', 'Mã', 'Thuộc về', 'Mã gốc', 'Tên / Nội dung', 'Công ty', 'Phòng', 'Đối tác / Đơn vị phát hành', 'Giá trị (đ)', 'Ngày ký / hiệu lực', 'Ngày hết hạn', 'Trạng thái'],
        rows: matchedRows.map(({ type, level, rec }) => [
          TYPE_LABEL[type], rec.code, ctrRepDetailDirectParentLabel(type, rec), rec.originalCode || '', `${'　'.repeat(level)}${rec.name}`,
          type === 'HD' ? companyNameById(rec.companyId) : '', type === 'HD' ? rec.deptName : '',
          type === 'HD' ? (rec.counterparty || '') : (rec.issuer || ''),
          rec.value || 0, fmtDateVN(rec.contractDate || rec.addendumDate || rec.effectiveDate || '') || '',
          fmtDateVN(rec.expiryDate) || '', contractStatusPlainLabel(rec.status)
        ]),
        filename: 'bao_cao_chi_tiet_hop_dong_bao_lanh.xlsx'
      };
    }
    function exportCtrRepDetailXlsx() {
      if (!ctrRepDetailExport.rows.length) return showToast('Không có dữ liệu để xuất.', 'warning');
      downloadXlsxFile(ctrRepDetailExport.filename, ctrRepDetailExport.header, ctrRepDetailExport.rows);
    }

    // --- "Đơn vị liên quan" (Công ty + Phòng) — dùng chung cho 3 form Hợp
    // đồng/Phụ lục/Bảo lãnh, mỗi form giữ 1 mảng {companyId, deptName} riêng
    // theo prefix ('contract'/'addendum'/'guarantee'). Không có cơ chế sửa
    // (chỉ tạo mới) nên luôn reset về rỗng khi mở modal. ---
    const relatedDeptsState = { contract: [], addendum: [], guarantee: [] };
    function resetRelatedDeptsState(prefix) {
      relatedDeptsState[prefix] = [];
      renderRelatedDeptsBox(prefix);
    }
    // Điền sẵn Đơn vị liên quan đã có khi mở form Sửa (resetRelatedDeptsState
    // chỉ dùng cho form Thêm — form trống).
    function prefillRelatedDeptsState(prefix, relatedDepts) {
      relatedDeptsState[prefix] = (relatedDepts || []).map(r => ({ companyId: r.companyId, deptName: r.deptName }));
      renderRelatedDeptsBox(prefix);
    }
    // Phòng chỉ lọc theo đúng Công ty đã chọn ở cùng dòng khi Phòng đó đã được
    // gán Đơn vị tổ chức tương ứng (module Bản quyền, depts.org_unit_id —
    // xem chú thích ở server.js/schema.sql). Phòng CHƯA gán (companyId NULL)
    // vẫn hiện cho mọi Công ty, tránh danh sách trống oan nếu dữ liệu module
    // Bản quyền chưa đối chiếu đủ.
    function relatedDeptOptionsForCompany(companyId) {
      if (!companyId) return ContractDB.depts;
      return ContractDB.depts.filter(d => !d.companyId || String(d.companyId) === String(companyId));
    }
    function renderRelatedDeptsBox(prefix) {
      const box = document.getElementById(`${prefix}RelatedDeptsBox`);
      if (!box) return;
      const rows = relatedDeptsState[prefix];
      if (rows.length === 0) {
        box.innerHTML = '<p class="text-[11px] text-gray-400 italic">Chưa thêm đơn vị liên quan nào.</p>';
        return;
      }
      box.innerHTML = rows.map((row, idx) => {
        const deptOptions = relatedDeptOptionsForCompany(row.companyId);
        return `
        <div class="related-dept-row">
          <select ${dchg('onRelatedDeptFieldChange', prefix, idx, 'companyId', LIVE_VALUE)} class="w-full border p-1.5 rounded text-xs bg-white">
            <option value="">-- Chọn Công ty --</option>
            ${ContractDB.companies.map(c => `<option value="${c.id}" ${String(c.id) === String(row.companyId) ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('')}
          </select>
          <select ${dchg('onRelatedDeptFieldChange', prefix, idx, 'deptName', LIVE_VALUE)} class="w-full border p-1.5 rounded text-xs bg-white" ${row.companyId ? '' : 'disabled title="Chọn Công ty trước"'}>
            <option value="">-- Chọn Phòng --</option>
            ${deptOptions.map(d => `<option value="${escapeHtml(d.name)}" ${d.name === row.deptName ? 'selected' : ''}>${escapeHtml(d.name)}</option>`).join('')}
          </select>
          <span ${dc('removeRelatedDeptRow', prefix, idx)} class="related-dept-remove-btn">✕</span>
        </div>
      `;
      }).join('');
    }
    function addRelatedDeptRow(prefix) {
      relatedDeptsState[prefix].push({ companyId: '', deptName: '' });
      renderRelatedDeptsBox(prefix);
    }
    function removeRelatedDeptRow(prefix, idx) {
      relatedDeptsState[prefix].splice(Number(idx), 1);
      renderRelatedDeptsBox(prefix);
    }
    function onRelatedDeptFieldChange(prefix, idx, field, value) {
      const row = relatedDeptsState[prefix][Number(idx)];
      row[field] = value;
      if (field === 'companyId') {
        // Đổi Công ty có thể khiến Phòng đang chọn không còn hợp lệ (đã gán
        // sang Công ty khác) — xóa lựa chọn cũ, rồi render lại để danh sách
        // Phòng lọc đúng theo Công ty mới.
        const dept = ContractDB.depts.find(d => d.name === row.deptName);
        if (dept && dept.companyId && String(dept.companyId) !== String(row.companyId)) {
          row.deptName = '';
        }
        renderRelatedDeptsBox(prefix);
      }
    }
    // Đọc lại state lúc lưu: bỏ dòng chưa chọn đủ Công ty+Phòng, gộp trùng
    // (cùng 1 cặp Công ty+Phòng chỉ giữ 1 lần).
    function getRelatedDeptsForSave(prefix) {
      const seen = new Set();
      const out = [];
      for (const row of relatedDeptsState[prefix]) {
        if (!row.companyId || !row.deptName) continue;
        const key = `${row.companyId}|||${row.deptName}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ companyId: Number(row.companyId), deptName: row.deptName });
      }
      return out;
    }
    function relatedDeptsDisplayLabel(relatedDepts) {
      if (!relatedDepts || relatedDepts.length === 0) return '';
      return relatedDepts.map(rd => `${rd.deptName} (${companyNameById(rd.companyId)})`).join(', ');
    }

    // --- Xem chi tiết Bảo lãnh (chỉ đọc) — mở trực tiếp từ tab "Bảo lãnh
    // phát hành", không cần quay lại tab Hợp đồng mới xem được thông tin +
    // file đính kèm. ---
    function openGuaranteeViewModal(id) {
      const g = ContractDB.guarantees.find(x => x.id === Number(id));
      if (!g) return;
      const termLabel = g.hasTerm ? `${fmtDateVN(g.effectiveDate)} → ${fmtDateVN(g.expiryDate)}` : `Hiệu lực từ ${fmtDateVN(g.effectiveDate)} — Vô thời hạn`;
      document.getElementById('guaranteeViewContent').innerHTML = `
        <div class="font-mono text-[11px] text-gray-400">${escapeHtml(g.code)}</div>
        <div class="font-bold text-gray-800">${escapeHtml(g.name)} ${contractStatusBadge(g.status)}</div>
        <div class="text-xs text-gray-500">Gắn với: ${escapeHtml(guaranteeParentRefLabel(g))}</div>
        <div class="text-xs text-gray-500">${g.issuer ? 'Đơn vị phát hành: ' + escapeHtml(g.issuer) + ' · ' : ''}${g.value ? 'Giá trị: ' + formatMoney(g.value) + ' · ' : ''}${termLabel}</div>
        ${g.relatedDepts && g.relatedDepts.length ? `<div class="text-xs text-indigo-600">🔗 Đơn vị liên quan: ${escapeHtml(relatedDeptsDisplayLabel(g.relatedDepts))}</div>` : ''}
        ${g.note ? `<div class="text-xs text-gray-600">Ghi chú: ${escapeHtml(g.note)}</div>` : ''}
        ${g.status === 'REJECTED' && g.rejectReason ? `<div class="text-xs text-red-600">Lý do từ chối: ${escapeHtml(g.rejectReason)}</div>` : ''}
        <div class="border-t pt-2.5 mt-1">${renderAttachmentList('GUARANTEE', g.id) || '<div class="text-xs text-gray-400 italic">Chưa có file đính kèm.</div>'}</div>
      `;
      document.getElementById('guaranteeViewModal').classList.remove('hidden');
    }
    function closeGuaranteeViewModal() { document.getElementById('guaranteeViewModal').classList.add('hidden'); }

    // --- In Hợp đồng/Bảo lãnh — mở bản tóm tắt gọn ở tab mới để in giấy
    // (không phải xuất PDF), quyền contractPrinter (cộng thêm) hoặc Manager/
    // Admin. ---
    function contractStatusPlainLabel(status) {
      return { PENDING: 'Chờ duyệt', APPROVED: 'Đang hiệu lực', REJECTED: 'Từ chối', TERMINATED: 'Đã thanh lý', REPLACED: 'Đã thay thế', EXPIRED: 'Hết hạn', INACTIVE: 'Hết hiệu lực', OBLIGATION_END: 'Chấm dứt nghĩa vụ bảo lãnh' }[status] || status;
    }
    function buildContractPrintHtml({ title, code, rows, attachments }) {
      const rowsHtml = rows.map(([label, value]) => `<tr><td class="label">${escapeHtml(label)}</td><td>${escapeHtml(String(value))}</td></tr>`).join('');
      const attHtml = attachments.length
        ? `<hr><div class="section-head">Danh sách file đính kèm</div><table>${attachments.map((f, i) => `<tr><td style="width:24px">${i + 1}.</td><td>${escapeHtml(f)}</td></tr>`).join('')}</table>`
        : '';
      const printedBy = escapeHtml(currentUser.name || currentUser.username);
      const printedAt = new Date().toLocaleString('vi-VN');
      return `<!DOCTYPE html><html lang="vi"><head><meta charset="UTF-8"><title>${escapeHtml(code)}</title><style>
        body { font-family: "Times New Roman", serif; padding: 32px 40px; color:#111; }
        h1 { font-size: 18px; text-align:center; margin:0 0 4px; }
        .sub { text-align:center; font-size:12px; color:#555; margin-bottom:20px; }
        table { width:100%; border-collapse: collapse; font-size: 13px; }
        table td { padding: 5px 4px; vertical-align: top; }
        td.label { color:#444; width: 160px; }
        hr { border:none; border-top:1px solid #ccc; margin:16px 0; }
        .section-head { font-size: 13px; font-weight:bold; margin-bottom:6px; }
        .foot { font-size: 11px; color:#777; text-align:right; margin-top: 24px; }
        @media print { body { padding: 0; } }
      </style></head><body>
        <h1>${escapeHtml(title.toUpperCase())}</h1>
        <div class="sub">Mã số: ${escapeHtml(code)}</div>
        <table>${rowsHtml}</table>
        ${attHtml}
        <div class="foot">In bởi: ${printedBy} — lúc ${printedAt}</div>
      </body></html>`;
    }
    function printContractRecord(type, id) {
      id = Number(id);
      let html;
      if (type === 'contract') {
        const c = ContractDB.contracts.find(x => x.id === id);
        if (!c) return;
        const atts = ContractDB.attachments.filter(a => a.recordType === 'CONTRACT' && a.recordId === id);
        html = buildContractPrintHtml({
          title: c.name,
          code: c.code,
          rows: [
            ['Công ty', companyNameById(c.companyId)],
            ['Phòng', c.deptName],
            c.counterparty ? ['Đối tác', c.counterparty] : null,
            c.originalCode ? ['Mã hợp đồng gốc', c.originalCode] : null,
            c.contractDate ? ['Ngày ký', fmtDateVN(c.contractDate)] : null,
            c.expiryDate ? ['Ngày hết hạn', fmtDateVN(c.expiryDate)] : null,
            c.value ? ['Giá trị hợp đồng', formatMoney(c.value)] : null,
            ['Trạng thái', contractStatusPlainLabel(c.status)],
            c.relatedDepts && c.relatedDepts.length ? ['Đơn vị liên quan', relatedDeptsDisplayLabel(c.relatedDepts)] : null,
            c.note ? ['Ghi chú', c.note] : null
          ].filter(Boolean),
          attachments: atts.map(a => a.fileName)
        });
      } else if (type === 'guarantee') {
        const g = ContractDB.guarantees.find(x => x.id === id);
        if (!g) return;
        const atts = ContractDB.attachments.filter(a => a.recordType === 'GUARANTEE' && a.recordId === id);
        const termLabel = g.hasTerm ? `${fmtDateVN(g.effectiveDate)} → ${fmtDateVN(g.expiryDate)}` : `Hiệu lực từ ${fmtDateVN(g.effectiveDate)} — Vô thời hạn`;
        html = buildContractPrintHtml({
          title: g.name,
          code: g.code,
          rows: [
            ['Gắn với', guaranteeParentRefLabel(g)],
            g.issuer ? ['Đơn vị phát hành', g.issuer] : null,
            g.originalCode ? ['Mã bảo lãnh phát hành gốc', g.originalCode] : null,
            g.value ? ['Giá trị bảo lãnh', formatMoney(g.value)] : null,
            ['Thời hạn', termLabel],
            ['Trạng thái', contractStatusPlainLabel(g.status)],
            g.relatedDepts && g.relatedDepts.length ? ['Đơn vị liên quan', relatedDeptsDisplayLabel(g.relatedDepts)] : null,
            g.note ? ['Ghi chú', g.note] : null
          ].filter(Boolean),
          attachments: atts.map(a => a.fileName)
        });
      } else {
        return;
      }
      const win = window.open('', '_blank', 'width=800,height=900');
      if (!win) { showToast('Trình duyệt chặn cửa sổ in — vui lòng cho phép pop-up.', 'warning'); return; }
      win.document.write(html);
      win.document.close();
      win.focus();
      setTimeout(() => win.print(), 300);
    }
