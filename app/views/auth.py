from flask import Blueprint, flash, redirect, render_template, request, session, url_for
from flask_login import current_user, login_required, login_user, logout_user

from app.database import User
from app.models import LoginUser

auth_bp = Blueprint('auth', __name__, url_prefix='/auth')


@auth_bp.route('/login/', methods=['GET', "POST"])
def login():
    if current_user.is_authenticated:
        return redirect(url_for('index_bp.index', page='monitor'))
    if request.method == 'GET':
        return render_template('auth/login.html')

    username = request.form.get('user', '').strip()
    password = request.form.get('pwd', '')
    user = User.query.filter_by(username=username).first()
    if user and user.check_password(password):
        login_user(LoginUser(user.id))
        session.permanent = True
        return redirect(url_for('index_bp.index', page='monitor'))

    flash('用户名或密码输入错误', 'error')
    return render_template('auth/login.html'), 401


@auth_bp.route('/logout/', methods=['GET', 'POST'])
@login_required
def logout():
    logout_user()
    session.clear()
    return redirect(url_for('auth.login'))
