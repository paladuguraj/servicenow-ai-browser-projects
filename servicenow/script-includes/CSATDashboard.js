var CSATDashboard = Class.create();
CSATDashboard.prototype = {
    initialize: function() {},

    // How a response was obtained, told apart by the survey sent. Only these
    // surveys are counted, so case surveys other than those named in
    // csat.dashboard.case_surveys stay out.
    METHODS: [
        {
            id: 'case',
            label: 'Case Auto CSAT',
            surveysProperty: 'csat.dashboard.case_surveys',
            defaultSurveys: 'Closed Case Survey'
        },
        { id: 'manual', label: 'CSAT Manual Tool - Manual', defaultSurveys: 'Managed Network Services Survey - Manual' },
        { id: 'schedule', label: 'CSAT Manual Tool - Schedule', defaultSurveys: 'Managed Network Services Survey - Schedule' }
    ],
    ALL: { id: 'all', label: 'All methods' },

    RANGES: [
        { id: '30d', label: 'Last 30 days' },
        { id: '90d', label: 'Last 90 days' },
        { id: '12m', label: 'Last 12 months' },
        { id: 'ytd', label: 'Year to date' },
        { id: 'all', label: 'All time' },
        { id: 'custom', label: 'Custom dates' }
    ],

    RATING_TYPES: 'scale,numericscale,boolean,choice',
    // Rating questions whose answers make up the satisfaction score.
    SCORE_TYPES: 'scale,numericscale',
    RECENT_LIMIT: 25,
    COMMENT_LIMIT: 20,
    EXPORT_LIMIT: 10000,
    PDF_RESPONSE_LIMIT: 500,
    PDF_PREFIX: 'csat-survey-dashboard',
    // asmt_metric_result stores a skipped question with actual_value "-1".
    UNANSWERED: '-1',

    getOptions: function() {
        return {
            methods: [this.ALL].concat(this.METHODS.map(function(m) { return { id: m.id, label: m.label }; })),
            ranges: this.RANGES
        };
    },

    _context: function(params) {
        params = params || {};
        var methods = this._methods();
        var method = null;
        for (var i = 0; i < methods.length; i++) {
            if (methods[i].id == params.method)
                method = methods[i];
        }
        var selected = method ? [method] : methods;
        var range = this._range(params.range, params.from, params.to);

        var surveyIds = [];
        var surveyMethod = {};
        selected.forEach(function(m) {
            m.surveys.forEach(function(s) {
                surveyIds.push(s.sys_id);
                surveyMethod[s.sys_id] = m;
            });
        });
        var conditions = this._conditions(range, surveyIds.length ? surveyIds : ['-1']);
        return {
            method: method ? { id: method.id, label: method.label } : this.ALL,
            selected: selected,
            surveyMethod: surveyMethod,
            range: range,
            conditions: conditions,
            encoded: conditions.join('^')
        };
    },

    getDashboard: function(params) {
        var ctx = this._context(params);
        var range = ctx.range;
        var conditions = ctx.conditions;
        var encoded = ctx.encoded;

        var states = this._countBy(encoded, 'state');
        var summary = this._summary(states);
        var questions = this._questions(conditions, ctx.surveyMethod);

        return {
            method: ctx.method,
            range: range,
            summary: summary,
            score: this._score(questions),
            byMethod: this._byMethod(ctx, questions),
            states: this._stateBars(states),
            trend: this._trend(encoded, range),
            questions: questions,
            comments: this._comments(ctx),
            recent: this._recent(ctx),
            links: {
                sent: '/asmt_assessment_instance_list.do?sysparm_query=' + encodeURIComponent(encoded + '^ORDERBYDESCsys_created_on'),
                responses: '/asmt_assessment_instance_list.do?sysparm_query=' + encodeURIComponent(encoded + '^state=complete^ORDERBYDESCtaken_on'),
                results: '/asmt_metric_result_list.do?sysparm_query=' + encodeURIComponent(this._prefixed(conditions).join('^') + '^ORDERBYDESCsys_created_on')
            }
        };
    },

    // Each method with the surveys it covers, resolved by name.
    _methods: function() {
        var methods = this.METHODS.map(function(m) {
            var names = (m.surveysProperty ? gs.getProperty(m.surveysProperty, m.defaultSurveys) : m.defaultSurveys)
                .split(',')
                .map(function(name) { return name.trim(); })
                .filter(function(name) { return name; });
            return { id: m.id, label: m.label, names: names, surveys: [] };
        });
        var all = [];
        methods.forEach(function(m) { all = all.concat(m.names); });
        var type = new GlideRecord('asmt_metric_type');
        type.addQuery('name', 'IN', all.join(','));
        type.query();
        while (type.next()) {
            var name = type.getValue('name');
            for (var i = 0; i < methods.length; i++) {
                if (methods[i].names.indexOf(name) != -1)
                    methods[i].surveys.push({ sys_id: type.getUniqueValue(), name: name });
            }
        }
        return methods;
    },

    /**
     * Dates are whole days in the viewer's time zone. "All time" has no bounds
     * and is bucketed by year; anything up to two years is bucketed by month.
     */
    _range: function(id, from, to) {
        var valid = /^\d{4}-\d{2}-\d{2}$/;
        var today = new GlideDateTime().getLocalDate().getValue();
        var range = { id: id || '12m', from: '', to: today, bucket: 'Month' };

        var start = new GlideDateTime();
        if (range.id == '30d') {
            start.addDaysLocalTime(-29);
            range.from = start.getLocalDate().getValue();
        } else if (range.id == '90d') {
            start.addDaysLocalTime(-89);
            range.from = start.getLocalDate().getValue();
        } else if (range.id == 'ytd') {
            range.from = today.substring(0, 4) + '-01-01';
        } else if (range.id == 'all') {
            range.to = '';
            range.bucket = 'Year';
        } else if (range.id == 'custom' && valid.test(from || '') && valid.test(to || '') && from <= to) {
            range.from = from;
            range.to = to;
        } else {
            range.id = '12m';
            start.addMonthsLocalTime(-11);
            range.from = start.getLocalDate().getValue().substring(0, 8) + '01';
        }

        if (range.from && range.to && this._monthIndex(range.to) - this._monthIndex(range.from) > 24)
            range.bucket = 'Year';
        return range;
    },

    // A survey belongs to one method whatever raised it, so a method shows the
    // same numbers on its own as under All methods.
    _conditions: function(range, surveyIds) {
        var parts = [];
        if (range.from)
            parts.push("sys_created_on>=javascript:gs.dateGenerate('" + range.from + "','start')");
        if (range.to)
            parts.push("sys_created_on<=javascript:gs.dateGenerate('" + range.to + "','end')");
        parts.push(surveyIds.length == 1 ? 'metric_type=' + surveyIds[0] : 'metric_typeIN' + surveyIds.join(','));
        return parts;
    },

    // The same conditions applied to asmt_metric_result through its instance.
    _prefixed: function(conditions) {
        return conditions.map(function(part) { return 'instance.' + part; });
    },

    _countBy: function(encoded, field) {
        var counts = {};
        var ga = new GlideAggregate('asmt_assessment_instance');
        ga.addEncodedQuery(encoded);
        ga.addAggregate('COUNT');
        ga.groupBy(field);
        ga.query();
        while (ga.next())
            counts[ga.getValue(field) || ''] = parseInt(ga.getAggregate('COUNT'), 10);
        return counts;
    },

    _summary: function(states) {
        var sent = 0;
        for (var s in states)
            sent += states[s];
        var responded = states.complete || 0;
        return {
            sent: sent,
            responded: responded,
            pending: (states.ready || 0) + (states.wip || 0),
            cancelled: (states.canceled || 0) + (states.expired || 0),
            responseRate: sent ? Math.round((responded / sent) * 1000) / 10 : 0
        };
    },

    _stateBars: function(states) {
        var labels = { complete: 'Completed', ready: 'Ready to take', wip: 'In progress', canceled: 'Cancelled', expired: 'Expired', '': '(no state)' };
        var order = ['complete', 'ready', 'wip', 'canceled', 'expired', ''];
        var bars = [];
        for (var i = 0; i < order.length; i++) {
            if (states[order[i]])
                bars.push({ id: order[i], label: labels[order[i]], count: states[order[i]] });
        }
        for (var s in states) {
            if (order.indexOf(s) == -1)
                bars.push({ id: s, label: s, count: states[s] });
        }
        return bars;
    },

    /**
     * Surveys sent per period (by sent date) beside the responses received in
     * the same period (by completion date), for surveys sent in the range.
     */
    _trend: function(encoded, range) {
        var sent = this._trendCounts(encoded, 'sys_created_on', range.bucket);
        var responded = this._trendCounts(encoded + '^state=complete^taken_onISNOTEMPTY', 'taken_on', range.bucket);
        var keys = this._bucketKeys(range, sent, responded);
        var buckets = [];
        for (var i = 0; i < keys.length; i++) {
            buckets.push({
                label: this._bucketLabel(keys[i], range.bucket),
                sent: sent[keys[i]] || 0,
                responded: responded[keys[i]] || 0
            });
        }
        return { bucket: range.bucket, buckets: buckets };
    },

    _trendCounts: function(encoded, field, bucket) {
        var counts = {};
        var ga = new GlideAggregate('asmt_assessment_instance');
        ga.addEncodedQuery(encoded);
        ga.addTrend(field, bucket);
        ga.addAggregate('COUNT');
        ga.query();
        while (ga.next())
            counts[this._bucketKey(ga.getValue('timeref'), bucket)] = parseInt(ga.getAggregate('COUNT'), 10);
        return counts;
    },

    // addTrend returns "M/YYYY" for months and "YYYY/YYYY" for years.
    _bucketKey: function(timeref, bucket) {
        var parts = String(timeref).split('/');
        if (bucket == 'Year')
            return parts[0];
        return parts[1] + '-' + (parts[0].length == 1 ? '0' + parts[0] : parts[0]);
    },

    _bucketKeys: function(range, sent, responded) {
        var keys = [];
        if (range.bucket == 'Month') {
            var first = this._monthIndex(range.from || range.to);
            var last = this._monthIndex(range.to);
            for (var m = first; m <= last; m++) {
                var month = (m % 12) + 1;
                keys.push(Math.floor(m / 12) + '-' + (month < 10 ? '0' + month : month));
            }
            return keys;
        }

        var years = Object.keys(sent).concat(Object.keys(responded)).map(Number).filter(function(y) { return y > 0; });
        if (range.from) years.push(parseInt(range.from.substring(0, 4), 10));
        if (range.to) years.push(parseInt(range.to.substring(0, 4), 10));
        if (!years.length)
            return keys;
        var lo = Math.min.apply(null, years);
        var hi = range.to ? parseInt(range.to.substring(0, 4), 10) : Math.max(Math.max.apply(null, years), parseInt(new GlideDateTime().getLocalDate().getValue().substring(0, 4), 10));
        for (var y = lo; y <= hi; y++)
            keys.push(String(y));
        return keys;
    },

    _bucketLabel: function(key, bucket) {
        if (bucket == 'Year')
            return key;
        var names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        return names[parseInt(key.substring(5, 7), 10) - 1] + ' ' + key.substring(2, 4);
    },

    _monthIndex: function(date) {
        return parseInt(date.substring(0, 4), 10) * 12 + parseInt(date.substring(5, 7), 10) - 1;
    },

    // Surveys sent and responses received for each method in view, with each
    // method's own satisfaction score.
    _byMethod: function(ctx, questions) {
        var rows = {};
        ctx.selected.forEach(function(m) {
            rows[m.id] = { id: m.id, label: m.label, surveys: m.names.join(', '), sent: 0, responded: 0 };
        });
        var ga = new GlideAggregate('asmt_assessment_instance');
        ga.addEncodedQuery(ctx.encoded);
        ga.addAggregate('COUNT');
        ga.groupBy('metric_type');
        ga.groupBy('state');
        ga.query();
        while (ga.next()) {
            var method = ctx.surveyMethod[ga.getValue('metric_type')];
            if (!method)
                continue;
            var count = parseInt(ga.getAggregate('COUNT'), 10);
            rows[method.id].sent += count;
            if (ga.getValue('state') == 'complete')
                rows[method.id].responded += count;
        }
        var self = this;
        return ctx.selected.map(function(m) {
            var row = rows[m.id];
            row.responseRate = row.sent ? Math.round((row.responded / row.sent) * 1000) / 10 : 0;
            row.score = self._score(questions.filter(function(q) { return q.method == m.id; }));
            return row;
        });
    },

    /**
     * One score across the rating-scale answers given: the average rating and
     * the share of answers in each question's top two options (4 or 5 on a
     * 1 to 5 scale). Every answer weighs the same, so the method with the most
     * responses carries the most weight. The average is only comparable when
     * the questions share a scale, so maxValue is left empty when they don't.
     */
    _score: function(questions) {
        var answers = 0;
        var weighted = 0;
        var satisfied = 0;
        var maxValues = [];
        var scoreTypes = this.SCORE_TYPES.split(',');
        questions.forEach(function(q) {
            if (scoreTypes.indexOf(q.datatype) == -1 || !q.options.length)
                return;
            var values = q.options.map(function(o) { return o.value; }).sort(function(a, b) { return b - a; });
            var threshold = values.length > 1 ? values[1] : values[0];
            q.options.forEach(function(o) {
                answers += o.count;
                weighted += o.value * o.count;
                if (o.value >= threshold)
                    satisfied += o.count;
            });
            if (q.total && maxValues.indexOf(q.maxValue) == -1)
                maxValues.push(q.maxValue);
        });
        return {
            answers: answers,
            satisfied: satisfied,
            satisfiedPercent: answers ? Math.round((satisfied / answers) * 1000) / 10 : null,
            average: answers ? Math.round((weighted / answers) * 100) / 100 : null,
            maxValue: maxValues.length == 1 ? maxValues[0] : null
        };
    },

    /**
     * Answer distribution per rating question from asmt_metric_result. Every
     * current answer option is listed, highest value first, including ones
     * nobody chose.
     */
    _questions: function(conditions, surveyMethod) {
        var questions = {};
        var order = [];
        var ga = new GlideAggregate('asmt_metric_result');
        ga.addEncodedQuery(this._prefixed(conditions).join('^'));
        ga.addQuery('metric.datatype', 'IN', this.RATING_TYPES);
        ga.addAggregate('COUNT');
        ga.groupBy('metric');
        ga.groupBy('metric_definition');
        ga.groupBy('actual_value');
        ga.query();
        while (ga.next()) {
            var metricId = ga.getValue('metric');
            if (!questions[metricId]) {
                questions[metricId] = {
                    sys_id: metricId,
                    name: ga.metric.getDisplayValue(),
                    survey: ga.metric.metric_type.getDisplayValue(),
                    answers: []
                };
                order.push(metricId);
            }
            questions[metricId].answers.push({
                definition: ga.getValue('metric_definition') || '',
                value: ga.getValue('actual_value'),
                count: parseInt(ga.getAggregate('COUNT'), 10)
            });
        }

        var self = this;
        var methodOrder = this.METHODS.map(function(m) { return m.id; });
        return order.map(function(metricId) {
            var bars = self._questionBars(questions[metricId]);
            var method = surveyMethod[bars.surveyId] || {};
            bars.method = method.id || '';
            bars.methodLabel = method.label || '';
            delete bars.surveyId;
            return bars;
        }).sort(function(a, b) {
            return (methodOrder.indexOf(a.method) - methodOrder.indexOf(b.method)) ||
                (a.retired - b.retired) || (b.total - a.total);
        });
    },

    /**
     * An answer counts towards the option it was given against. When that
     * option has since been deleted (the reference is cleared), it counts
     * towards the current option with the same value. Anything left, such as
     * the 0 that New Numeric Scale used to record for "not answered", has no
     * current option and is kept out of the counts and the average.
     */
    _questionBars: function(question) {
        var options = [];
        var byId = {};
        var byValue = {};
        var def = new GlideRecord('asmt_metric_definition');
        def.addQuery('metric', question.sys_id);
        def.query();
        while (def.next()) {
            var option = {
                label: def.getValue('display'),
                value: parseFloat(def.getValue('value')) || 0,
                count: 0
            };
            byId[def.getUniqueValue()] = option;
            byValue[String(option.value)] = option;
            options.push(option);
        }

        var total = 0;
        var excluded = 0;
        question.answers.forEach(function(answer) {
            var target = byId[answer.definition];
            if (!target && answer.value !== null && answer.value !== '')
                target = byValue[String(parseFloat(answer.value))];
            if (target) {
                target.count += answer.count;
                total += answer.count;
            } else {
                excluded += answer.count;
            }
        });
        options.sort(function(a, b) { return b.value - a.value; });

        var weighted = 0;
        var top = 0;
        options.forEach(function(option) {
            weighted += option.value * option.count;
            if (option.value > top) top = option.value;
            option.percent = total ? Math.round((option.count / total) * 1000) / 10 : 0;
        });
        question.total = total;
        var metric = new GlideRecord('asmt_metric');
        metric.get(question.sys_id);
        return {
            name: question.name,
            survey: question.survey,
            surveyId: metric.getValue('metric_type') || '',
            datatype: metric.getValue('datatype') || '',
            // Answers to a question taken off the survey stay on the dashboard.
            retired: metric.getValue('active') != '1',
            excluded: excluded,
            total: question.total,
            average: question.total ? Math.round((weighted / question.total) * 100) / 100 : null,
            maxValue: top,
            options: options
        };
    },

    _comments: function(ctx) {
        var comments = [];
        var gr = new GlideRecord('asmt_metric_result');
        gr.addEncodedQuery(this._prefixed(ctx.conditions).join('^'));
        gr.addQuery('metric.datatype', 'string');
        gr.addNotNullQuery('string_value');
        gr.addQuery('string_value', '!=', this.UNANSWERED);
        gr.orderByDesc('sys_created_on');
        gr.setLimit(this.COMMENT_LIMIT);
        gr.query();
        while (gr.next()) {
            comments.push({
                text: gr.getValue('string_value'),
                question: gr.metric.getDisplayValue(),
                survey: gr.instance.metric_type.getDisplayValue(),
                method: this._methodLabel(ctx, gr.instance.metric_type + ''),
                user: gr.instance.user.getDisplayValue(),
                on: gr.instance.taken_on.getDisplayValue() || gr.getDisplayValue('sys_created_on'),
                instance: gr.getValue('instance')
            });
        }
        return comments;
    },

    _methodLabel: function(ctx, surveyId) {
        var method = ctx.surveyMethod[surveyId];
        return method ? method.label : '';
    },

    _recent: function(ctx) {
        var rows = [];
        var gr = new GlideRecord('asmt_assessment_instance');
        gr.addEncodedQuery(ctx.encoded + '^state=complete');
        gr.orderByDesc('taken_on');
        gr.setLimit(this.RECENT_LIMIT);
        gr.query();
        var triggers = [];
        while (gr.next()) {
            triggers.push({ table: gr.getValue('trigger_table'), id: gr.getValue('trigger_id') });
            rows.push({
                sys_id: gr.getUniqueValue(),
                number: gr.getValue('number'),
                survey: gr.metric_type.getDisplayValue() || '(no survey type)',
                method: this._methodLabel(ctx, gr.getValue('metric_type')),
                user: gr.user.getDisplayValue(),
                taken_on: gr.getDisplayValue('taken_on'),
                taken_sort: gr.getValue('taken_on') || '',
                trigger_id: gr.getValue('trigger_id'),
                rating: this._primaryRating(gr.getUniqueValue())
            });
        }
        var sources = this._sources(triggers);
        rows.forEach(function(row) {
            var source = sources[row.trigger_id] || {};
            row.account = source.account || '';
            row.source = source.number || '';
            delete row.trigger_id;
        });
        return rows;
    },

    SOURCE_ACCOUNT_FIELDS: { u_x_csat_survey_request: 'u_company' },

    // The account and case number (or CSAT requester) behind each survey,
    // looked up in batches per table. Query rules on CSM tables hide partner
    // accounts, so they are bypassed.
    _sources: function(triggers) {
        var sources = {};
        var byTable = {};
        triggers.forEach(function(t) {
            if (!t.table || !t.id)
                return;
            byTable[t.table] = byTable[t.table] || [];
            byTable[t.table].push(t.id);
        });
        for (var table in byTable) {
            var ids = this._unique(byTable[table]);
            var accountField = this.SOURCE_ACCOUNT_FIELDS[table] || 'account';
            for (var start = 0; start < ids.length; start += 500) {
                var gr = new GlideRecord(table);
                if (!gr.isValid())
                    break;
                gr.setWorkflow(false);
                gr.addQuery('sys_id', 'IN', ids.slice(start, start + 500).join(','));
                gr.query();
                while (gr.next()) {
                    var number = '';
                    if (gr.isValidField('number'))
                        number = gr.getValue('number') || '';
                    else if (gr.isValidField('u_requested_by') && !gr.u_requested_by.nil())
                        number = 'Request by ' + gr.getDisplayValue('u_requested_by');
                    sources[gr.getUniqueValue()] = {
                        number: number,
                        account: gr.isValidField(accountField) ? gr.getDisplayValue(accountField) : ''
                    };
                }
            }
        }
        return sources;
    },

    /**
     * One row per survey sent, newest first, with each answer in a column
     * named after its question. Questions that share a name (every survey asks
     * "Overall Service Quality") share a column.
     */
    getExportRows: function(params, respondedOnly, limit) {
        var ctx = this._context(params);
        var max = limit || this.EXPORT_LIMIT;
        var rows = [];
        var triggers = [];
        var truncated = false;

        var gr = new GlideRecord('asmt_assessment_instance');
        gr.addEncodedQuery(ctx.encoded + (respondedOnly ? '^state=complete' : ''));
        gr.orderByDesc(respondedOnly ? 'taken_on' : 'sys_created_on');
        gr.setLimit(max + 1);
        gr.query();
        // Reference and choice labels are resolved once per value rather than
        // per row, which keeps a 10,000-row export to a few seconds.
        var userIds = [];
        var surveyNames = {};
        var stateLabels = {};
        while (gr.next()) {
            if (rows.length == max) {
                truncated = true;
                break;
            }
            var surveyId = gr.getValue('metric_type') || '';
            if (!(surveyId in surveyNames))
                surveyNames[surveyId] = surveyId ? gr.metric_type.getDisplayValue() : '(no survey type)';
            var state = gr.getValue('state') || '';
            if (!(state in stateLabels))
                stateLabels[state] = gr.getDisplayValue('state');
            triggers.push({ table: gr.getValue('trigger_table'), id: gr.getValue('trigger_id') });
            userIds.push(gr.getValue('user'));
            rows.push({
                sys_id: gr.getUniqueValue(),
                number: gr.getValue('number'),
                survey: surveyNames[surveyId],
                method: this._methodLabel(ctx, surveyId),
                user_id: gr.getValue('user'),
                state: stateLabels[state],
                responded: state == 'complete',
                sent_on: gr.getDisplayValue('sys_created_on'),
                due_on: gr.getDisplayValue('due_date'),
                taken_on: gr.getDisplayValue('taken_on'),
                trigger_id: gr.getValue('trigger_id')
            });
        }

        var users = this._names('sys_user', userIds);
        var sources = this._sources(triggers);
        var answers = this._answers(ctx.conditions);
        rows.forEach(function(row) {
            var source = sources[row.trigger_id] || {};
            row.user = users[row.user_id] || '';
            row.account = source.account || '';
            row.source = source.number || '';
            row.answers = answers.byInstance[row.sys_id] || {};
            delete row.trigger_id;
            delete row.user_id;
        });

        return {
            method: ctx.method,
            range: ctx.range,
            questions: answers.columns,
            rows: rows,
            truncated: truncated,
            limit: max
        };
    },

    _unique: function(values) {
        var seen = {};
        return values.filter(function(value) {
            if (!value || seen[value])
                return false;
            seen[value] = true;
            return true;
        });
    },

    _names: function(table, sysIds) {
        var names = {};
        var ids = this._unique(sysIds);
        for (var start = 0; start < ids.length; start += 500) {
            var gr = new GlideRecord(table);
            gr.setWorkflow(false);
            gr.addQuery('sys_id', 'IN', ids.slice(start, start + 500).join(','));
            gr.query();
            while (gr.next())
                names[gr.getUniqueValue()] = gr.getDisplayValue();
        }
        return names;
    },

    _answers: function(conditions) {
        var columns = [];
        var byInstance = {};
        var gr = new GlideRecord('asmt_metric_result');
        gr.addEncodedQuery(this._prefixed(conditions).join('^') + '^instance.state=complete');
        gr.orderBy('metric.order');
        gr.query();
        while (gr.next()) {
            var question = gr.metric.getDisplayValue();
            if (columns.indexOf(question) == -1)
                columns.push(question);
            var value = this.RATING_TYPES.split(',').indexOf(gr.metric.datatype + '') != -1
                ? this._ratingLabel(gr)
                : gr.getValue('string_value') || gr.getValue('actual_value') || '';
            if (!value || value == this.UNANSWERED)
                continue;
            var instance = gr.getValue('instance');
            byInstance[instance] = byInstance[instance] || {};
            byInstance[instance][question] = value;
        }
        return { columns: columns, byInstance: byInstance };
    },

    /**
     * Renders the dashboard and its responses to a PDF attached to the
     * requesting user, replacing that user's previous dashboard PDF.
     */
    generatePdf: function(params) {
        var dash = this.getDashboard(params);
        var responses = this.getExportRows(params, true, this.PDF_RESPONSE_LIMIT);
        var userId = gs.getUserID();
        this._purgePdfs(userId);

        var name = this.PDF_PREFIX + '-' + dash.method.id + '-' + new GlideDateTime().getLocalDate().getValue();
        try {
            new sn_pdfgeneratorutils.PDFGenerationAPI().convertToPDF(this._pdfHtml(dash, responses), 'sys_user', userId, name);
        } catch (e) {
            return { error: 'PDF could not be generated: ' + e.message };
        }

        var att = new GlideRecord('sys_attachment');
        att.addQuery('table_name', 'sys_user');
        att.addQuery('table_sys_id', userId);
        att.addQuery('file_name', 'STARTSWITH', this.PDF_PREFIX);
        att.orderByDesc('sys_created_on');
        att.setLimit(1);
        att.query();
        if (!att.next())
            return { error: 'PDF was generated but the file could not be located.' };
        // sys_attachment.do bounces portal users to navpage.do instead of
        // serving the file.
        return {
            file_name: att.getValue('file_name'),
            url: '/api/now/attachment/' + att.getUniqueValue() + '/file'
        };
    },

    _purgePdfs: function(userId) {
        var att = new GlideRecord('sys_attachment');
        att.addQuery('table_name', 'sys_user');
        att.addQuery('table_sys_id', userId);
        att.addQuery('file_name', 'STARTSWITH', this.PDF_PREFIX);
        att.query();
        while (att.next())
            att.deleteRecord();
    },

    _pdfHtml: function(dash, responses) {
        var esc = function(v) {
            return GlideStringUtil.escapeHTML(v === null || v === undefined ? '' : String(v));
        };
        var bar = function(value, max, colour) {
            var width = value && max ? Math.max(1, Math.round((value / max) * 100)) : 0;
            return '<div class="track"><div style="background:' + colour + ';height:9px;width:' + width + '%;"></div></div>';
        };
        var maxOf = function(list, read) {
            return list.reduce(function(m, item) { return Math.max(m, read(item)); }, 0);
        };
        var s = dash.summary;
        var period = dash.range.from ? 'Sent ' + dash.range.from + ' to ' + dash.range.to : 'All surveys ever sent';
        var html = [];

        html.push('<html><head><meta charset="utf-8"/><style>');
        html.push('body{font-family:Arial,Helvetica,sans-serif;font-size:10px;color:#25313d;}');
        html.push('h1{font-size:18px;margin:0 0 4px;} h2{font-size:13px;margin:16px 0 6px;} h3{font-size:11px;margin:10px 0 4px;}');
        html.push('.meta{color:#6b7580;font-size:9px;margin-bottom:12px;}');
        html.push('table{border-collapse:collapse;width:100%;margin-bottom:10px;}');
        html.push('th,td{border:1px solid #c8d1da;padding:3px 5px;text-align:left;vertical-align:top;}');
        html.push('th{background:#eef2f6;} td.n{text-align:right;width:50px;} td.b{width:45%;}');
        html.push('.track{background:#eef2f6;height:9px;width:100%;}');
        html.push('.tiles td{text-align:center;font-size:16px;font-weight:bold;color:#0b5cab;}');
        html.push('.tiles th{text-align:center;font-weight:normal;font-size:9px;color:#6b7580;}');
        html.push('</style></head><body>');

        var scoreText = function(score) {
            return {
                satisfied: score.satisfiedPercent === null ? '-' : score.satisfiedPercent + '%',
                average: score.average === null ? '-' : score.average + (score.maxValue ? ' / ' + score.maxValue : '')
            };
        };
        var overall = scoreText(dash.score);

        html.push('<h1>Survey Management Dashboard: ' + esc(dash.method.label) + '</h1>');
        html.push('<div class="meta">' + esc(period) +
            '<br/>Generated ' + esc(new GlideDateTime().getDisplayValue()) + ' by ' + esc(gs.getUserDisplayName()) + '</div>');

        html.push('<table class="tiles"><tr><th>Satisfied (top two answers)</th><th>Average rating</th><th>Rated answers</th></tr>');
        html.push('<tr><td>' + overall.satisfied + '</td><td>' + esc(overall.average) + '</td><td>' + dash.score.answers + '</td></tr></table>');
        html.push('<table class="tiles"><tr><th>Surveys sent</th><th>Responses received</th><th>Response rate</th><th>Awaiting response</th><th>Cancelled / expired</th></tr>');
        html.push('<tr><td>' + s.sent + '</td><td>' + s.responded + '</td><td>' + s.responseRate + '%</td><td>' + s.pending + '</td><td>' + s.cancelled + '</td></tr></table>');

        html.push('<h2>By method</h2><table><tr><th>Method</th><th>Sent</th><th>Responses</th><th>Rate</th><th>Rated answers</th><th>Average</th><th>Satisfied</th></tr>');
        dash.byMethod.forEach(function(m) {
            var t = scoreText(m.score);
            html.push('<tr><td>' + esc(m.label) + '<br/><span class="meta">' + esc(m.surveys) + '</span></td><td class="n">' + m.sent + '</td><td class="n">' + m.responded +
                '</td><td class="n">' + m.responseRate + '%</td><td class="n">' + m.score.answers + '</td><td class="n">' + esc(t.average) + '</td><td class="n">' + t.satisfied + '</td></tr>');
        });
        html.push('</table>');

        var trendMax = maxOf(dash.trend.buckets, function(b) { return Math.max(b.sent, b.responded); });
        html.push('<h2>Sent vs responses by ' + (dash.trend.bucket == 'Year' ? 'year' : 'month') + '</h2>');
        html.push('<table><tr><th>Period</th><th>Sent</th><th class="b"></th><th>Responses</th><th class="b"></th></tr>');
        dash.trend.buckets.forEach(function(b) {
            html.push('<tr><td>' + esc(b.label) + '</td><td class="n">' + b.sent + '</td><td class="b">' + bar(b.sent, trendMax, '#9fb8d4') +
                '</td><td class="n">' + b.responded + '</td><td class="b">' + bar(b.responded, trendMax, '#0b5cab') + '</td></tr>');
        });
        html.push('</table>');

        var stateMax = maxOf(dash.states, function(st) { return st.count; });
        html.push('<h2>Survey status</h2><table><tr><th>Status</th><th>Surveys</th><th class="b"></th></tr>');
        dash.states.forEach(function(st) {
            html.push('<tr><td>' + esc(st.label) + '</td><td class="n">' + st.count + '</td><td class="b">' + bar(st.count, stateMax, '#0b5cab') + '</td></tr>');
        });
        html.push('</table>');

        if (dash.questions.length) {
            html.push('<h2>How people answered</h2>');
            dash.questions.forEach(function(q) {
                var optionMax = maxOf(q.options, function(o) { return o.count; });
                html.push('<h3>' + esc(q.name) + ' <span class="meta">' + esc(q.methodLabel || q.survey) +
                    (q.retired ? ' &middot; question no longer asked' : '') +
                    (q.average !== null ? ' &middot; average ' + q.average + (q.maxValue ? ' / ' + q.maxValue : '') : '') +
                    ' &middot; ' + q.total + ' answers' +
                    (q.excluded ? ' &middot; ' + q.excluded + ' not counted (no current answer option)' : '') + '</span></h3>');
                html.push('<table><tr><th>Answer</th><th>Count</th><th>%</th><th class="b"></th></tr>');
                q.options.forEach(function(o) {
                    html.push('<tr><td>' + esc(o.label) + '</td><td class="n">' + o.count + '</td><td class="n">' + o.percent + '%</td><td class="b">' + bar(o.count, optionMax, '#0b5cab') + '</td></tr>');
                });
                html.push('</table>');
            });
        }

        html.push('<h2>Responses received (' + responses.rows.length + ')</h2>');
        if (responses.rows.length) {
            html.push('<table><tr><th>Survey</th><th>Method</th><th>Taken</th><th>By</th><th>Account</th><th>From</th>');
            responses.questions.forEach(function(q) { html.push('<th>' + esc(q) + '</th>'); });
            html.push('</tr>');
            responses.rows.forEach(function(r) {
                html.push('<tr><td>' + esc(r.number) + '<br/>' + esc(r.survey) + '</td><td>' + esc(r.method) + '</td><td>' + esc(r.taken_on) + '</td><td>' + esc(r.user) +
                    '</td><td>' + esc(r.account) + '</td><td>' + esc(r.source) + '</td>');
                responses.questions.forEach(function(q) { html.push('<td>' + esc(r.answers[q]) + '</td>'); });
                html.push('</tr>');
            });
            html.push('</table>');
        }
        if (responses.truncated)
            html.push('<div class="meta">Only the latest ' + responses.limit + ' responses are listed. Use the Excel or CSV export for every survey.</div>');

        html.push('</body></html>');
        return html.join('');
    },

    // The first rating question answered, shown as "question: answer".
    _primaryRating: function(instanceId) {
        var gr = new GlideRecord('asmt_metric_result');
        gr.addQuery('instance', instanceId);
        gr.addQuery('metric.datatype', 'IN', this.RATING_TYPES);
        gr.orderBy('metric.order');
        gr.setLimit(1);
        gr.query();
        if (!gr.next())
            return '';
        var label = this._ratingLabel(gr);
        return label ? gr.metric.getDisplayValue() + ': ' + label : '';
    },

    /**
     * The answer option a rating result was given against, by reference or,
     * when that option was deleted, by value. Empty when no current option
     * matches, the same rule the answer chart uses.
     */
    _ratingLabel: function(result) {
        var label = result.metric_definition.nil() ? '' : result.metric_definition.getDisplayValue();
        if (label)
            return label;
        var value = result.getValue('actual_value');
        if (value === null || value === '')
            return '';
        var metricId = result.getValue('metric');
        this._optionLabels = this._optionLabels || {};
        if (!this._optionLabels[metricId]) {
            var labels = {};
            var def = new GlideRecord('asmt_metric_definition');
            def.addQuery('metric', metricId);
            def.query();
            while (def.next())
                labels[String(parseFloat(def.getValue('value')) || 0)] = def.getValue('display');
            this._optionLabels[metricId] = labels;
        }
        return this._optionLabels[metricId][String(parseFloat(value))] || '';
    },

    type: 'CSATDashboard'
};
