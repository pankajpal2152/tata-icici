(function () {
    const state = {
        activeTab: 'pending',
        payments: [],
        selected: new Set(),
        drawerPayment: null,
        demoMode: false
    };

    const viewStatusMap = {
        pending: ['PENDING_PROCESSING'],
        initiate: ['INITIATE_BANK_PAYMENT'],
        process: ['READY_FOR_PROCESSING', 'FILE_GENERATED'],
        hold: ['ON_HOLD'],
        underProcess: ['SENT_TO_BANK', 'PENDING'],
        closed: ['SUCCESS', 'FAILED']
    };

    const localTemplate = [
        ['OTP_96', 1.00],
        ['OTP_99', 0.50],
        ['OTP_104', 20.00],
        ['OTP_118', 2.00],
        ['OTP_142', 2000.00],
        ['P0070', 6000.00],
        ['P0163', 165200.00],
        ['P0173', 249975.00],
        ['P0177', 27000.00],
        ['P0180', 3000.00]
    ];

    let localPayments = createLocalPayments();
    let localBatches = [];
    let localLogs = [];

    const tabLabels = {
        pending: 'Pending Processing',
        initiate: 'Initiate Payment',
        process: 'Process To Bank',
        hold: 'On Hold',
        underProcess: 'Payment Under Process',
        closed: 'Closed Payment'
    };

    const partners = [
        'Tangentech Solutions Private Limited',
        '5RCycle Foundation',
        'A L Wagh Enterprises',
        'Bhagwatti Impex',
        'Kindness Practice Foundation',
        'Ishan Electrical',
        'LOKBHARTI',
        'ATT CORP'
    ];

    const budgetCentres = [
        'TATA SONS PRIVATE LIMITED',
        'TPREL',
        'Special Fund FY 2026',
        'Sports&Welfare',
        'TPCDT COMMON POOL',
        'Corp CR - PSP - FY25',
        'AIG',
        'Corp CR'
    ];

    const els = {
        tabs: document.querySelectorAll('.tab'),
        crumbLabel: document.getElementById('crumbLabel'),
        searchInput: document.getElementById('searchInput'),
        dateInput: document.getElementById('dateInput'),
        clearFiltersBtn: document.getElementById('clearFiltersBtn'),
        seedBtn: document.getElementById('seedBtn'),
        refreshBtn: document.getElementById('refreshBtn'),
        loadingState: document.getElementById('loadingState'),
        emptyState: document.getElementById('emptyState'),
        tableHead: document.getElementById('tableHead'),
        tableBody: document.getElementById('tableBody'),
        stageActionBar: document.getElementById('stageActionBar'),
        processToBankBtn: document.getElementById('processToBankBtn'),
        handoffBtn: document.getElementById('handoffBtn'),
        drawer: document.getElementById('paymentDrawer'),
        drawerOverlay: document.getElementById('drawerOverlay'),
        closeDrawerBtn: document.getElementById('closeDrawerBtn'),
        drawerInitiateBtn: document.getElementById('drawerInitiateBtn'),
        tdsInput: document.getElementById('tdsInput'),
        processDateInput: document.getElementById('processDateInput'),
        toast: document.getElementById('toast'),
        runOutboundBtn: document.getElementById('runOutboundBtn'),
        runBankBtn: document.getElementById('runBankBtn'),
        runInboundBtn: document.getElementById('runInboundBtn'),
        runReconciliationBtn: document.getElementById('runReconciliationBtn'),
        batchList: document.getElementById('batchList'),
        fileLogList: document.getElementById('fileLogList'),
        handoffNotice: document.getElementById('handoffNotice')
    };

    function todayIso() {
        const now = new Date();
        const offset = now.getTimezoneOffset() * 60000;
        return new Date(now.getTime() - offset).toISOString().slice(0, 10);
    }

    function createLocalPayments() {
        const now = new Date().toISOString();
        return localTemplate.map(([transactionId, amount], index) => ({
            id: index + 1,
            transaction_id: transactionId,
            amount,
            batch_file_name: null,
            status: 'PENDING_PROCESSING',
            utr_number: null,
            remarks: null,
            created_at: now,
            updated_at: now
        }));
    }

    function localRowsForView(view) {
        const statuses = viewStatusMap[view] || viewStatusMap.pending;
        return localPayments.filter(payment => statuses.includes(payment.status));
    }

    function localTransition(transactionIds, fromStatuses, toStatus) {
        const now = new Date().toISOString();
        localPayments = localPayments.map(payment => {
            if (transactionIds.includes(payment.transaction_id) && fromStatuses.includes(payment.status)) {
                localLogs.unshift({
                    direction: 'UI',
                    file_name: payment.transaction_id,
                    file_key: payment.transaction_id,
                    status: toStatus,
                    message: `Moved from ${payment.status} to ${toStatus}`,
                    created_at: now
                });
                return { ...payment, status: toStatus, updated_at: now };
            }
            return payment;
        });
    }

    function localGenerateHandoff(transactionIds) {
        const now = new Date();
        const iso = now.toISOString();
        const date = iso.slice(0, 10).replace(/-/g, '');
        const fileName = `ICICI_Batch_${date}_${Date.now()}.txt`;
        const selectedRows = localPayments.filter(payment => transactionIds.includes(payment.transaction_id) && payment.status === 'READY_FOR_PROCESSING');

        let content = 'TransactionID,Amount,Status\n';
        selectedRows.forEach(payment => {
            content += `${payment.transaction_id},${payment.amount},INITIATED\n`;
        });

        localPayments = localPayments.map(payment => {
            if (selectedRows.some(row => row.transaction_id === payment.transaction_id)) {
                return {
                    ...payment,
                    status: 'FILE_GENERATED',
                    batch_file_name: fileName,
                    updated_at: iso
                };
            }
            return payment;
        });

        localBatches.unshift({
            id: Date.now(),
            batch_file_name: fileName,
            s3_key: `upload-payment-file/${fileName}`,
            status: 'FILE_GENERATED',
            payment_count: selectedRows.length,
            updated_at: iso
        });

        return { fileName, content };
    }

    function formatDateTime(value) {
        if (!value) return '-';
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return '-';

        return date.toLocaleString('en-IN', {
            day: '2-digit',
            month: 'short',
            year: 'numeric',
            hour: 'numeric',
            minute: '2-digit'
        });
    }

    function formatAmount(value) {
        const number = Number(value || 0);
        return number.toLocaleString('en-IN', {
            minimumFractionDigits: number % 1 === 0 ? 0 : 2,
            maximumFractionDigits: 2
        });
    }

    function getPaymentMeta(payment, index) {
        const ref = payment.transaction_id || '';
        const numericSeed = Math.abs(ref.split('').reduce((sum, char) => sum + char.charCodeAt(0), 0));
        const amount = Number(payment.amount || 0);
        const tds = payment.status === 'PENDING_PROCESSING' && amount < 1 ? 0.12 : 0;

        return {
            referenceNo: ref,
            type: ref.startsWith('OTP') ? 'One Time Payment' : (ref === 'P0070' ? 'MULTIYEAR' : 'ANNUAL'),
            installmentNo: ref === 'P0070' ? 'MILESTONE - 2' : (ref.startsWith('P') ? 'MILESTONE - 1' : ''),
            budgetCentre: budgetCentres[numericSeed % budgetCentres.length],
            partner: partners[(numericSeed + index) % partners.length],
            invoiceAmount: amount,
            tds,
            payableAmount: Math.max(amount - tds, 0),
            processDate: payment.updated_at || payment.created_at,
            status: payment.status || '-',
            utrNumber: payment.utr_number || '-',
            remarks: payment.remarks || '-',
            batchFileName: payment.batch_file_name || '-'
        };
    }

    async function apiJson(url, options) {
        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), 7000);

        const response = await fetch(url, {
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            ...options
        }).finally(() => window.clearTimeout(timeout));

        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            throw new Error(data.error || data.message || 'Request failed');
        }
        return data;
    }

    function showToast(message, detail, isError) {
        els.toast.classList.toggle('error', Boolean(isError));
        els.toast.innerHTML = `${message}${detail ? `<small>${detail}</small>` : ''}`;
        els.toast.classList.remove('hidden');
        window.clearTimeout(showToast.timer);
        showToast.timer = window.setTimeout(() => els.toast.classList.add('hidden'), 3600);
    }

    function showHandoffNotice(fileName) {
        const s3Key = `upload-payment-file/${fileName}`;
        els.handoffNotice.classList.remove('hidden');
        els.handoffNotice.innerHTML = `
            <strong>Generated TXT File:</strong>
            <span title="${fileName}">${fileName}</span>
            <small title="${s3Key}">Uploaded to S3 ${s3Key}. Next run Outbound Watcher to send it to bank.</small>
        `;
    }

    function clearHandoffNotice() {
        els.handoffNotice.classList.add('hidden');
        els.handoffNotice.innerHTML = '';
    }

    function setLoading(isLoading) {
        els.loadingState.classList.toggle('hidden', !isLoading);
    }

    function updateTabUrl(tab) {
        const url = new URL(window.location.href);
        if (tab === 'pending') {
            url.searchParams.delete('tab');
        } else {
            url.searchParams.set('tab', tab);
        }
        window.history.replaceState(null, '', url);
    }

    function setActiveTab(tab, updateUrl = true) {
        state.activeTab = tabLabels[tab] ? tab : 'pending';
        state.selected.clear();
        if (updateUrl) updateTabUrl(state.activeTab);
        els.tabs.forEach(button => button.classList.toggle('active', button.dataset.tab === state.activeTab));
        els.crumbLabel.textContent = tabLabels[state.activeTab] || tabLabels.pending;
        if (state.demoMode) {
            state.payments = localRowsForView(state.activeTab);
            renderTable();
            loadSummary();
        }
        loadPayments(false);
    }

    function filteredPayments() {
        const search = els.searchInput.value.trim().toLowerCase();
        if (!search) return state.payments;

        return state.payments.filter((payment, index) => {
            const meta = getPaymentMeta(payment, index);
            return Object.values(meta).some(value => String(value).toLowerCase().includes(search));
        });
    }

    function getColumns() {
        if (state.activeTab === 'pending') {
            return [
                ['sl', 'S/L', 'center'],
                ['referenceNo', 'Reference No.'],
                ['type', 'Type'],
                ['installmentNo', 'Installment No.'],
                ['budgetCentre', 'Budget Centre'],
                ['partner', 'Partner'],
                ['invoiceAmount', 'Invoice Amount(Rs)', 'numeric'],
                ['tds', 'TDS(Rs)', 'numeric'],
                ['payableAmount', 'Payable Amount(Rs)', 'numeric'],
                ['details', 'Details', 'center'],
                ['paymentAction', 'Payment Action', 'center']
            ];
        }

        if (state.activeTab === 'initiate') {
            return [
                ['select', 'Select All', 'center'],
                ['referenceNo', 'Reference No.'],
                ['type', 'Type'],
                ['installmentNo', 'Installment No.'],
                ['budgetCentre', 'Budget Centre'],
                ['partner', 'Partner'],
                ['payableAmount', 'Payable Amount(Rs)', 'numeric'],
                ['invoiceAmount', 'Invoice Amount(Rs)', 'numeric'],
                ['details', 'Details', 'center']
            ];
        }

        if (state.activeTab === 'process') {
            return [
                ['select', 'Select All', 'center'],
                ['referenceNo', 'Reference No.'],
                ['installmentNo', 'Installment No.'],
                ['budgetCentre', 'Budget Centre'],
                ['partner', 'Partner'],
                ['invoiceAmount', 'Invoice Amount(Rs)', 'numeric'],
                ['tds', 'TDS(Rs)', 'numeric'],
                ['payableAmount', 'Payable Amount(Rs)', 'numeric'],
                ['status', 'Status'],
                ['processDate', 'Payment Process Date'],
                ['details', 'Details', 'center']
            ];
        }

        if (state.activeTab === 'underProcess') {
            return [
                ['sl', 'S/L', 'center'],
                ['referenceNo', 'Reference No.'],
                ['batchFileName', 'Batch File'],
                ['status', 'Bank Status'],
                ['payableAmount', 'Payable Amount(Rs)', 'numeric'],
                ['utrNumber', 'UTR Number'],
                ['details', 'Details', 'center']
            ];
        }

        if (state.activeTab === 'closed') {
            return [
                ['sl', 'S/L', 'center'],
                ['referenceNo', 'Reference No.'],
                ['status', 'Final Status'],
                ['utrNumber', 'UTR Number'],
                ['remarks', 'Remarks'],
                ['processDate', 'Updated At']
            ];
        }

        return [
            ['sl', 'S/L', 'center'],
            ['referenceNo', 'Reference No.'],
            ['type', 'Type'],
            ['budgetCentre', 'Budget Centre'],
            ['partner', 'Partner'],
            ['payableAmount', 'Payable Amount(Rs)', 'numeric'],
            ['details', 'Details', 'center']
        ];
    }

    function renderHead(columns, rows) {
        els.tableHead.innerHTML = '';
        const tr = document.createElement('tr');

        columns.forEach(([key, label, align]) => {
            const th = document.createElement('th');
            th.className = align || '';

            if (key === 'select') {
                const selectableRows = state.activeTab === 'process'
                    ? rows.filter(row => row.status === 'READY_FOR_PROCESSING')
                    : rows;
                const wrapper = document.createElement('label');
                wrapper.className = 'select-all-label';
                const checkbox = document.createElement('input');
                checkbox.type = 'checkbox';
                checkbox.checked = selectableRows.length > 0 && selectableRows.every(row => state.selected.has(row.transaction_id));
                checkbox.addEventListener('change', () => {
                    selectableRows.forEach(row => {
                        if (checkbox.checked) state.selected.add(row.transaction_id);
                        else state.selected.delete(row.transaction_id);
                    });
                    renderTable();
                });
                wrapper.append(checkbox, document.createElement('br'), label);
                th.appendChild(wrapper);
            } else {
                th.textContent = label;
            }

            tr.appendChild(th);
        });

        els.tableHead.appendChild(tr);
    }

    function statusPill(status) {
        const span = document.createElement('span');
        span.className = 'status-pill neutral';

        if (status === 'SUCCESS') span.className = 'status-pill success';
        if (status === 'FAILED') span.className = 'status-pill failed';
        if (status === 'PENDING' || status === 'SENT_TO_BANK') span.className = 'status-pill pending';

        span.textContent = status.replaceAll('_', ' ');
        return span;
    }

    function renderCell(tr, key, payment, meta, index) {
        const td = document.createElement('td');

        if (key === 'select') {
            td.className = 'center';
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.disabled = state.activeTab === 'process' && payment.status !== 'READY_FOR_PROCESSING';
            checkbox.checked = state.selected.has(payment.transaction_id);
            checkbox.addEventListener('change', () => {
                if (checkbox.checked) state.selected.add(payment.transaction_id);
                else state.selected.delete(payment.transaction_id);
                renderStageActions();
            });
            td.appendChild(checkbox);
        } else if (key === 'sl') {
            td.className = 'center';
            td.textContent = String(index + 1);
        } else if (key === 'details') {
            td.className = 'center';
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'mini-button more';
            button.textContent = 'More';
            button.addEventListener('click', () => {
                showToast(meta.referenceNo, `${meta.partner} | ${meta.budgetCentre}`);
            });
            td.appendChild(button);
        } else if (key === 'paymentAction') {
            td.className = 'center';
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'mini-button initiate';
            button.textContent = 'Initiate';
            button.addEventListener('click', () => openDrawer(payment));
            td.appendChild(button);
        } else if (key === 'status') {
            td.appendChild(statusPill(meta.status));
        } else if (['invoiceAmount', 'tds', 'payableAmount'].includes(key)) {
            td.className = 'numeric';
            td.textContent = formatAmount(meta[key]);
        } else if (key === 'processDate') {
            td.textContent = formatDateTime(meta.processDate);
        } else {
            td.textContent = meta[key] || '-';
        }

        tr.appendChild(td);
    }

    function renderStageActions() {
        const canProcess = state.activeTab === 'initiate';
        const canHandoff = state.activeTab === 'process';
        const hasSelection = state.selected.size > 0;

        els.stageActionBar.classList.toggle('hidden', !(canProcess || canHandoff));
        els.processToBankBtn.classList.toggle('hidden', !canProcess);
        els.handoffBtn.classList.toggle('hidden', !canHandoff);
        els.processToBankBtn.disabled = !hasSelection;
        els.handoffBtn.disabled = !hasSelection;
    }

    function renderTable() {
        const rows = filteredPayments();
        const columns = getColumns();
        renderHead(columns, rows);
        els.tableBody.innerHTML = '';

        rows.forEach((payment, index) => {
            const tr = document.createElement('tr');
            const meta = getPaymentMeta(payment, index);
            columns.forEach(([key]) => renderCell(tr, key, payment, meta, index));
            els.tableBody.appendChild(tr);
        });

        els.emptyState.classList.toggle('hidden', rows.length > 0);
        renderStageActions();
    }

    async function loadPayments(showLoading = true) {
        if (showLoading) setLoading(true);
        try {
            const data = await apiJson(`/api/payments?view=${encodeURIComponent(state.activeTab)}`);
            state.demoMode = false;
            state.payments = data.payments || [];
            renderTable();
        } catch (error) {
            state.demoMode = true;
            state.payments = localRowsForView(state.activeTab);
            renderTable();
        } finally {
            if (showLoading) setLoading(false);
            loadSummary();
        }
    }

    async function loadSummary() {
        if (state.demoMode) {
            renderActivityList(els.batchList, localBatches, 'batch');
            renderActivityList(els.fileLogList, localLogs, 'file');
            return;
        }

        try {
            const data = await apiJson('/api/payments/dashboard-summary');
            renderActivityList(els.batchList, data.batches || [], 'batch');
            renderActivityList(els.fileLogList, data.fileLogs || [], 'file');
        } catch (error) {
            renderActivityList(els.batchList, [], 'batch');
            renderActivityList(els.fileLogList, [], 'file');
        }
    }

    function renderActivityList(container, rows, type) {
        container.innerHTML = '';
        if (!rows.length) {
            const empty = document.createElement('div');
            empty.className = 'activity-item';
            empty.innerHTML = '<div><div class="activity-title">No activity yet</div><div class="activity-meta">Run the demo flow to populate this section.</div></div>';
            container.appendChild(empty);
            return;
        }

        rows.forEach(row => {
            const item = document.createElement('div');
            item.className = 'activity-item';
            const title = type === 'batch' ? row.batch_file_name : row.file_name;
            const meta = type === 'batch'
                ? `${row.s3_key || '-'} | ${formatDateTime(row.updated_at || row.generated_at)}`
                : `${row.direction} | ${row.message || row.file_key}`;

            item.innerHTML = `
                <div>
                    <div class="activity-title" title="${title || '-'}">${title || '-'}</div>
                    <div class="activity-meta" title="${meta}">${meta}</div>
                </div>
                ${statusPill(row.status || '-').outerHTML}
            `;
            container.appendChild(item);
        });
    }

    function openDrawer(payment) {
        state.drawerPayment = payment;
        els.drawer.classList.remove('hidden');
        els.drawerOverlay.classList.remove('hidden');
    }

    function closeDrawer() {
        state.drawerPayment = null;
        els.drawer.classList.add('hidden');
        els.drawerOverlay.classList.add('hidden');
    }

    function selectedAction() {
        const checked = document.querySelector('input[name="paymentAction"]:checked');
        return checked ? checked.value : 'proceed';
    }

    async function submitDrawerAction() {
        if (!state.drawerPayment) return;

        els.drawerInitiateBtn.disabled = true;
        try {
            const action = selectedAction();
            if (state.demoMode) {
                localTransition(
                    [state.drawerPayment.transaction_id],
                    ['PENDING_PROCESSING', 'ON_HOLD'],
                    action === 'hold' ? 'ON_HOLD' : 'INITIATE_BANK_PAYMENT'
                );
                closeDrawer();
                showToast('Process Completed Successfully', action === 'hold' ? 'Payment moved to On Hold.' : 'Payment moved to Initiate Bank Payment.');
                setActiveTab(action === 'hold' ? 'hold' : 'initiate');
                return;
            }

            const data = await apiJson('/api/payments/initiate', {
                method: 'POST',
                body: JSON.stringify({
                    transactionIds: [state.drawerPayment.transaction_id],
                    action,
                    tds: els.tdsInput.value,
                    tentativeProcessDate: els.processDateInput.value
                })
            });

            closeDrawer();
            showToast('Process Completed Successfully', data.message);
            setActiveTab(action === 'hold' ? 'hold' : 'initiate');
        } catch (error) {
            showToast('Payment action failed', error.message, true);
        } finally {
            els.drawerInitiateBtn.disabled = false;
        }
    }

    async function processSelectedToBank() {
        const transactionIds = Array.from(state.selected);
        if (transactionIds.length === 0) return;

        els.processToBankBtn.disabled = true;
        try {
            if (state.demoMode) {
                localTransition(transactionIds, ['INITIATE_BANK_PAYMENT'], 'READY_FOR_PROCESSING');
                showToast('Process Completed Successfully', 'Selected payment(s) are ready for handoff generation.');
                setActiveTab('process');
                return;
            }

            const data = await apiJson('/api/payments/process-to-bank', {
                method: 'POST',
                body: JSON.stringify({ transactionIds })
            });
            showToast('Process Completed Successfully', data.message);
            setActiveTab('process');
        } catch (error) {
            showToast('Process to bank failed', error.message, true);
        } finally {
            els.processToBankBtn.disabled = false;
        }
    }

    function extractFileName(response) {
        const header = response.headers.get('Content-Disposition') || '';
        const match = header.match(/filename="?([^"]+)"?/i);
        return match ? match[1] : `ICICI_Handoff_${Date.now()}.txt`;
    }

    async function downloadHandoff() {
        const transactionIds = Array.from(state.selected);
        if (transactionIds.length === 0) return;

        els.handoffBtn.disabled = true;
        try {
            if (state.demoMode) {
                const result = localGenerateHandoff(transactionIds);
                const blob = new Blob([result.content], { type: 'text/plain' });
                const url = URL.createObjectURL(blob);
                const link = document.createElement('a');
                link.href = url;
                link.download = result.fileName;
                document.body.appendChild(link);
                link.click();
                link.remove();
                URL.revokeObjectURL(url);

                showHandoffNotice(result.fileName);
                showToast('Process Completed Successfully', `${result.fileName} generated in UI demo mode.`);
                state.selected.clear();
                await loadPayments();
                await loadSummary();
                return;
            }

            const response = await fetch(`/api/payments/download-batch?transactionIds=${encodeURIComponent(transactionIds.join(','))}`);
            if (!response.ok) {
                const errorData = await response.json().catch(() => ({}));
                throw new Error(errorData.error || errorData.message || 'Failed to generate handoff file');
            }

            const blob = await response.blob();
            const fileName = extractFileName(response);
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = fileName;
            document.body.appendChild(link);
            link.click();
            link.remove();
            URL.revokeObjectURL(url);

            showHandoffNotice(fileName);
            showToast('Process Completed Successfully', `${fileName} generated and uploaded to S3 upload-payment-file folder.`);
            state.selected.clear();
            await loadPayments();
            await loadSummary();
        } catch (error) {
            showToast('Handoff generation failed', error.message, true);
        } finally {
            els.handoffBtn.disabled = false;
        }
    }

    async function seedDemoData() {
        els.seedBtn.disabled = true;
        try {
            if (state.demoMode) {
                localPayments = createLocalPayments();
                localBatches = [];
                localLogs = [];
                clearHandoffNotice();
                showToast('Demo Data Ready', `${localPayments.length} local payment rows prepared.`);
                setActiveTab('pending');
                return;
            }

            const data = await apiJson('/api/demo/seed-payments', { method: 'POST', body: '{}' });
            clearHandoffNotice();
            showToast('Demo Data Ready', `${data.insertedOrUpdated} payment rows prepared.`);
            setActiveTab('pending');
        } catch (error) {
            state.demoMode = true;
            localPayments = createLocalPayments();
            localBatches = [];
            localLogs = [];
            clearHandoffNotice();
            showToast('Demo Data Ready', 'Using local UI demo data because the database API is unavailable.');
            setActiveTab('pending');
        } finally {
            els.seedBtn.disabled = false;
        }
    }

    async function runWatcher(url, successMessage, button) {
        button.disabled = true;
        try {
            if (state.demoMode && url.includes('run-outbound')) {
                const now = new Date().toISOString();
                localPayments = localPayments.map(payment => {
                    if (payment.status === 'FILE_GENERATED') {
                        return { ...payment, status: 'SENT_TO_BANK', updated_at: now };
                    }
                    return payment;
                });
                localBatches = localBatches.map(batch => (
                    batch.status === 'FILE_GENERATED'
                        ? { ...batch, status: 'SENT_TO_BANK', sent_to_bank_at: now, updated_at: now }
                        : batch
                ));
                localLogs.unshift({
                    direction: 'OUTBOUND',
                    file_name: localBatches[0] ? localBatches[0].batch_file_name : 'No pending file',
                    file_key: localBatches[0] ? localBatches[0].s3_key : '-',
                    status: 'SUCCESS',
                    message: 'Demo outbound watcher moved generated files to bank processing.',
                    created_at: now
                });
                showToast(successMessage, 'Generated file moved to Payment Under Process.');
                setActiveTab('underProcess');
                return;
            }

            if (state.demoMode && url.includes('run-inbound')) {
                const now = new Date().toISOString();
                localLogs.unshift({
                    direction: 'INBOUND_SFTP',
                    file_name: `ICICI_Response_${Date.now()}.txt`,
                    file_key: 'response-payment-file/',
                    status: 'SUCCESS',
                    message: 'Demo inbound poller uploaded bank response to S3 response-payment-file/.',
                    created_at: now
                });
                showToast(successMessage, 'Bank response file uploaded to response-payment-file/. Run reconciliation next.');
                await loadSummary();
                return;
            }

            if (state.demoMode && url.includes('run-reconciliation')) {
                const now = new Date().toISOString();
                localPayments = localPayments.map((payment, index) => {
                    if (payment.status === 'SENT_TO_BANK') {
                        return {
                            ...payment,
                            status: 'SUCCESS',
                            utr_number: `ICI${Date.now()}${index}`.slice(0, 18),
                            remarks: null,
                            updated_at: now
                        };
                    }
                    return payment;
                });
                localLogs.unshift({
                    direction: 'RECONCILIATION',
                    file_name: `ICICI_Response_${Date.now()}.txt`,
                    file_key: 'archive-payment-file/',
                    status: 'SUCCESS',
                    message: 'Demo reconciliation updated UTR/final status and archived response file in S3 archive-payment-file/.',
                    created_at: now
                });
                showToast(successMessage, 'Bank response processed, UTR saved, and response archived.');
                setActiveTab('closed');
                return;
            }

            if (state.demoMode && url.includes('run-bank-simulator')) {
                const now = new Date().toISOString();
                localLogs.unshift({
                    direction: 'MOCK_BANK',
                    file_name: `ICICI_Response_${Date.now()}.txt`,
                    file_key: 'mock-bank-output',
                    status: 'SUCCESS',
                    message: 'Demo bank generated response file for pending request.',
                    created_at: now
                });
                showToast(successMessage, 'Mock bank response file is ready for inbound poller.');
                await loadSummary();
                return;
            }

            const data = await apiJson(url, { method: 'POST', body: '{}' });
            showToast(successMessage, data.message);
            if (url.includes('run-outbound')) {
                setActiveTab('underProcess');
            } else if (url.includes('run-inbound')) {
                setActiveTab('underProcess');
            } else if (url.includes('run-reconciliation')) {
                setActiveTab('closed');
            } else {
                await loadPayments();
            }
            await loadSummary();
        } catch (error) {
            showToast(successMessage + ' failed', error.message, true);
        } finally {
            button.disabled = false;
        }
    }

    function bindEvents() {
        els.tabs.forEach(button => {
            button.addEventListener('click', () => setActiveTab(button.dataset.tab));
        });

        els.searchInput.addEventListener('input', renderTable);
        els.clearFiltersBtn.addEventListener('click', () => {
            els.searchInput.value = '';
            els.dateInput.value = todayIso();
            renderTable();
        });

        els.refreshBtn.addEventListener('click', loadPayments);
        els.seedBtn.addEventListener('click', seedDemoData);
        els.processToBankBtn.addEventListener('click', processSelectedToBank);
        els.handoffBtn.addEventListener('click', downloadHandoff);
        els.closeDrawerBtn.addEventListener('click', closeDrawer);
        els.drawerOverlay.addEventListener('click', closeDrawer);
        els.drawerInitiateBtn.addEventListener('click', submitDrawerAction);
        els.runOutboundBtn.addEventListener('click', () => runWatcher('/api/demo/run-outbound', 'Outbound Watcher Completed', els.runOutboundBtn));
        els.runBankBtn.addEventListener('click', () => runWatcher('/api/demo/run-bank-simulator', 'Mock Bank Completed', els.runBankBtn));
        els.runInboundBtn.addEventListener('click', () => runWatcher('/api/demo/run-inbound', 'Inbound Polling Completed', els.runInboundBtn));
        els.runReconciliationBtn.addEventListener('click', () => runWatcher('/api/demo/run-reconciliation', 'Reconciliation Completed', els.runReconciliationBtn));

        document.querySelectorAll('.radio-card input').forEach(input => {
            input.addEventListener('change', () => {
                document.querySelectorAll('.radio-card').forEach(card => {
                    card.classList.toggle('selected', card.querySelector('input').checked);
                });
            });
        });
    }

    function init() {
        const requestedTab = new URLSearchParams(window.location.search).get('tab');
        state.activeTab = tabLabels[requestedTab] ? requestedTab : 'pending';
        els.dateInput.value = todayIso();
        els.processDateInput.value = todayIso();
        els.processDateInput.min = todayIso();
        bindEvents();
        state.demoMode = true;
        setActiveTab(state.activeTab, false);
    }

    init();
})();
