(function() {
    var dashboard = new CSATDashboard();

    function readParams() {
        return {
            method: input.method,
            range: input.range,
            from: input.from,
            to: input.to
        };
    }

    if (input && input.action === 'export') {
        data.export = dashboard.getExportRows(readParams());
        return;
    }

    if (input && input.action === 'pdf') {
        data.pdf = dashboard.generatePdf(readParams());
        return;
    }

    data.options = dashboard.getOptions();

    var params = { method: 'all', range: '12m' };
    if (input && input.action === 'load')
        params = readParams();
    else if ($sp.getParameter('method'))
        params.method = $sp.getParameter('method');
    // Links saved from the tabbed dashboard used ?program=case.
    else if ($sp.getParameter('program') == 'case')
        params.method = 'case';

    data.dashboard = dashboard.getDashboard(params);
})();
